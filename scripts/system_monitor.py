"""System monitor overlay for Stable Diffusion WebUI Forge (neo / classic).

Registers two small FastAPI endpoints:

    GET /sd-webui-system-monitor/api/stats   -> CPU / RAM / GPU usage and temperatures
    GET /sd-webui-system-monitor/api/config  -> overlay settings from webui options

The frontend lives in ../javascript/system-monitor.js and is loaded automatically
by the webui from every extension's ``javascript`` directory.
"""

from __future__ import annotations

import platform
import shutil
import subprocess
import threading
import time

import psutil
from fastapi import FastAPI
from fastapi.responses import JSONResponse
import gradio as gr

from modules import script_callbacks, shared

API_PREFIX = "/sd-webui-system-monitor"
SETTINGS_SECTION = ("system_monitor", "System Monitor")
CACHE_SECONDS = 0.5
GB = 1024.0 ** 3
MIB = 1024.0

# Warm up psutil's internal cpu_percent delta calculation so the first poll is
# not always reported as 0%.
psutil.cpu_percent(interval=None)

_cache_lock = threading.Lock()
_cache = {"ts": 0.0, "data": None}


def _number(value, default=None):
    try:
        if value is None:
            return default
        text = str(value).strip()
        if not text or text.upper() in {"N/A", "NA", "--", "NONE"}:
            return default
        return float(text)
    except (TypeError, ValueError):
        return default


def _cpu_temperature():
    """Return (celsius, sensor_name) or (None, None) when unavailable."""
    try:
        sensors = psutil.sensors_temperatures(fahrenheit=False)
    except Exception:
        return None, None
    if not sensors:
        return None, None

    preferred = ("package", "tctl", "tdie", "soc", "core", "cpu")
    for keyword in preferred:
        for name, entries in sensors.items():
            if keyword in name.lower() and entries:
                value = _number(entries[0].current)
                if value is not None:
                    return value, name

    for name, entries in sensors.items():
        if entries:
            value = _number(entries[0].current)
            if value is not None:
                return value, name
    return None, None


def _run_nvidia_smi(fields):
    executable = shutil.which("nvidia-smi")
    if not executable:
        return None

    command = [
        executable,
        "--query-gpu=" + ",".join(fields),
        "--format=csv,noheader,nounits",
    ]
    kwargs = {
        "stdout": subprocess.PIPE,
        "stderr": subprocess.PIPE,
        "timeout": 3,
        "text": True,
    }
    if platform.system() == "Windows":
        # Avoid flashing a console window on every refresh.
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)

    try:
        result = subprocess.run(command, **kwargs)
    except Exception:
        return None
    if result.returncode != 0:
        return None
    return [line for line in result.stdout.splitlines() if line.strip()]


def _nvidia_gpus():
    """GPU data via nvidia-smi, with a fallback query for older drivers."""
    full_fields = [
        "index",
        "name",
        "utilization.gpu",
        "utilization.memory",
        "memory.used",
        "memory.total",
        "temperature.gpu",
        "power.draw",
    ]
    basic_fields = full_fields[:-1]
    lines = _run_nvidia_smi(full_fields)
    fields = full_fields
    if not lines:
        lines = _run_nvidia_smi(basic_fields)
        fields = basic_fields
    if not lines:
        return None

    gpus = []
    for line in lines:
        parts = [part.strip() for part in line.split(",")]
        if len(parts) < len(fields):
            continue
        values = dict(zip(fields, parts))
        mem_used = _number(values["memory.used"], 0.0)
        mem_total = _number(values["memory.total"], 0.0)
        # utilization.memory is the memory-controller busy rate, not allocation.
        # The bar must show used / total VRAM, so compute it from the sizes.
        mem_busy_percent = _number(values["utilization.memory"])
        mem_percent = (mem_used / mem_total * 100.0) if mem_total > 0 else None
        gpus.append(
            {
                "index": int(_number(values["index"], len(gpus))),
                "name": values["name"],
                "util": _number(values["utilization.gpu"]),
                "mem_used_gb": round(mem_used / MIB, 2),
                "mem_total_gb": round(mem_total / MIB, 2),
                "mem_percent": mem_percent,
                "mem_busy_percent": mem_busy_percent,
                "temp": _number(values["temperature.gpu"]),
                "power": _number(values.get("power.draw")),
                "source": "nvidia-smi",
            }
        )
    return gpus or None


def _pynvml_gpus():
    """Fallback for systems where nvidia-smi is not on PATH."""
    try:
        import pynvml
    except Exception:
        return None

    initialized = False
    try:
        pynvml.nvmlInit()
        initialized = True
        count = pynvml.nvmlDeviceGetCount()
        gpus = []
        for index in range(count):
            handle = pynvml.nvmlDeviceGetHandleByIndex(index)
            name = pynvml.nvmlDeviceGetName(handle)
            if isinstance(name, bytes):
                name = name.decode("utf-8", errors="replace")
            memory = pynvml.nvmlDeviceGetMemoryInfo(handle)
            try:
                util = float(pynvml.nvmlDeviceGetUtilizationRates(handle).gpu)
            except Exception:
                util = None
            try:
                temp = float(
                    pynvml.nvmlDeviceGetTemperature(handle, pynvml.NVML_TEMPERATURE_GPU)
                )
            except Exception:
                temp = None
            try:
                power = pynvml.nvmlDeviceGetPowerUsage(handle) / 1000.0
            except Exception:
                power = None
            mem_total = memory.total / MIB
            mem_used = memory.used / MIB
            gpus.append(
                {
                    "index": index,
                    "name": name,
                    "util": util,
                    "mem_used_gb": round(mem_used / MIB, 2),
                    "mem_total_gb": round(mem_total / MIB, 2),
                    "mem_percent": (mem_used / mem_total * 100.0) if mem_total else None,
                    "mem_busy_percent": None,
                    "temp": temp,
                    "power": power,
                    "source": "pynvml",
                }
            )
        return gpus or None
    except Exception:
        return None
    finally:
        if initialized:
            try:
                pynvml.nvmlShutdown()
            except Exception:
                pass


def _torch_gpus():
    """Last-resort CUDA info via torch (no utilization / temperature)."""
    try:
        import torch
    except Exception:
        return None
    if not getattr(torch.cuda, "is_available", lambda: False)():
        return None

    gpus = []
    try:
        for index in range(torch.cuda.device_count()):
            info = torch.cuda.mem_get_info(index)
            free, total = float(info[0]), float(info[1])
            used = max(0.0, total - free)
            gpus.append(
                {
                    "index": index,
                    "name": torch.cuda.get_device_name(index),
                    "util": None,
                    "mem_used_gb": round(used / MIB, 2),
                    "mem_total_gb": round(total / MIB, 2),
                    "mem_percent": (used / total * 100.0) if total else None,
                    "mem_busy_percent": None,
                    "temp": None,
                    "power": None,
                    "source": "torch",
                }
            )
    except Exception:
        return None
    return gpus or None


def collect_stats():
    cpu_temp, cpu_temp_name = _cpu_temperature()
    virtual = psutil.virtual_memory()
    swap = psutil.swap_memory()

    try:
        process_rss = psutil.Process().memory_info().rss / GB
    except Exception:
        process_rss = None

    try:
        cpu_freq = psutil.cpu_freq(percpu=False)
        cpu_freq_mhz = round(float(cpu_freq.current), 1) if cpu_freq and cpu_freq.current else None
    except Exception:
        cpu_freq_mhz = None

    gpus = _nvidia_gpus() or _pynvml_gpus() or _torch_gpus() or []

    return {
        "ok": True,
        "ts": time.time(),
        "cpu": {
            "percent": round(psutil.cpu_percent(interval=None), 1),
            "logical_cores": psutil.cpu_count(logical=True),
            "freq_mhz": cpu_freq_mhz,
            "temp": round(cpu_temp, 1) if cpu_temp is not None else None,
            "temp_name": cpu_temp_name,
        },
        "memory": {
            "percent": round(virtual.percent, 1),
            "used_gb": round(virtual.used / GB, 2),
            "total_gb": round(virtual.total / GB, 2),
            "swap_percent": round(swap.percent, 1),
        },
        "process": {"rss_gb": round(process_rss, 2) if process_rss is not None else None},
        "gpus": gpus,
    }


def get_stats():
    now = time.monotonic()
    with _cache_lock:
        if _cache["data"] is not None and now - _cache["ts"] < CACHE_SECONDS:
            return _cache["data"]
        try:
            data = collect_stats()
        except Exception as exc:
            data = {"ok": False, "error": str(exc), "ts": time.time()}
        _cache["ts"] = now
        _cache["data"] = data
        return data


def get_config():
    opts = shared.opts
    interval = _number(getattr(opts, "system_monitor_interval", 2.0), 2.0)
    return {
        "enabled": bool(getattr(opts, "system_monitor_enabled", True)),
        "interval": min(10.0, max(0.5, interval)),
    }


def on_app_started(_demo, app: FastAPI):
    existing = {getattr(route, "path", None) for route in app.routes}

    if API_PREFIX + "/api/stats" not in existing:

        @app.get(API_PREFIX + "/api/stats", include_in_schema=False)
        def stats_endpoint():
            return JSONResponse(content=get_stats(), headers={"Cache-Control": "no-store"})

    if API_PREFIX + "/api/config" not in existing:

        @app.get(API_PREFIX + "/api/config", include_in_schema=False)
        def config_endpoint():
            return JSONResponse(content=get_config(), headers={"Cache-Control": "no-store"})


def _add_option(key, info):
    """neo requires (key, info); older A1111/Forge forks only accept (info)."""
    try:
        shared.opts.add_option(key, info)
    except TypeError:
        shared.opts.add_option(info)


def on_ui_settings():
    _add_option(
        "system_monitor_enabled",
        shared.OptionInfo(
            True,
            "Enable system monitor overlay on the generation tabs",
            section=SETTINGS_SECTION,
        ),
    )
    _add_option(
        "system_monitor_interval",
        shared.OptionInfo(
            2.0,
            "System monitor refresh interval (seconds)",
            gr.Slider,
            {"minimum": 0.5, "maximum": 10.0, "step": 0.5},
            section=SETTINGS_SECTION,
        ),
    )


script_callbacks.on_app_started(on_app_started)
script_callbacks.on_ui_settings(on_ui_settings)
