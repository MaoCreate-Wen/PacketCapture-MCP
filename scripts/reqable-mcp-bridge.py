# Reqable MCP Bridge
#
# Purpose: write completed Reqable HTTP sessions into NDJSON so
# PacketCapture-MCP can import and analyze them.
#
# Reqable official script callbacks are onRequest(context, request) and
# onResponse(context, response). The request snapshot is stored in
# context.shared during onRequest and joined with the response in onResponse.
# This script is passive: it does not modify requests or responses.

import base64
import datetime
import hashlib
import json
import os
import time
import traceback
import urllib.parse
import urllib.request

EVENTS_PATH = "C:\\Users\\Fhw20\\Desktop\\Code\\PacketCapture-MCP\\reqable-inbox\\events.ndjson"
RECEIVER_URL = ""
SCHEMA = "reqable-mcp-bridge.v2.ndjson"
TEXT_LIMIT = int(os.environ.get("REQABLE_MCP_TEXT_LIMIT", "0") or "0")
SHARED_REQUEST_KEY = "reqable_mcp_request"
SHARED_STARTED_EPOCH_MS_KEY = "reqable_mcp_started_epoch_ms"


def _now_iso():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def _epoch_ms():
    return int(time.time() * 1000)


def _get(obj, *names, default=None):
    if obj is None:
        return default
    for name in names:
        if isinstance(obj, dict) and name in obj:
            return obj.get(name)
        if hasattr(obj, name):
            try:
                return getattr(obj, name)
            except Exception:
                pass
        getter = getattr(obj, "get", None)
        if callable(getter):
            try:
                value = getter(name)
                if value is not None:
                    return value
            except Exception:
                pass
    return default


def _first(*values):
    for value in values:
        if value is not None:
            return value
    return None


def _text(value):
    if value is None:
        return None
    if isinstance(value, bytes):
        for encoding in ("utf-8", "gb18030"):
            try:
                return value.decode(encoding)
            except Exception:
                pass
        return None
    if isinstance(value, bytearray):
        return _text(bytes(value))
    if isinstance(value, memoryview):
        return _text(value.tobytes())
    if isinstance(value, (str, int, float, bool)):
        return str(value)
    try:
        return json.dumps(value, ensure_ascii=False, default=str)
    except Exception:
        return str(value)


def _limit_text(text):
    if text is None:
        return None, False
    if TEXT_LIMIT <= 0 or len(text) <= TEXT_LIMIT:
        return text, False
    return text[:TEXT_LIMIT] + "\n...[truncated %d chars]" % (len(text) - TEXT_LIMIT), True


def _is_probably_binary(text):
    if text is None:
        return False
    sample = text[:4096]
    if "\x00" in sample:
        return True
    control = 0
    for char in sample:
        code = ord(char)
        if code < 32 and char not in ("\r", "\n", "\t"):
            control += 1
    return control > max(8, len(sample) // 20)


def _as_bytes(value):
    if isinstance(value, bytes):
        return value
    if isinstance(value, bytearray):
        return bytes(value)
    if isinstance(value, memoryview):
        return value.tobytes()
    return None


def _extract_body_value(message):
    body = _get(message, "body", "text", "content", "data", "payload")
    if body is None:
        return None
    if isinstance(body, (bytes, bytearray, memoryview, str, int, float, bool)):
        return body
    nested = _first(
        _get(body, "text", "string", "content", "data", "payload", "value"),
        _get(body, "bytes", "raw", "buffer"),
    )
    return nested if nested is not None else body


def _body_info(message):
    value = _extract_body_value(message)
    if value is None:
        return {"body": None, "bodySizeBytes": 0}

    raw_bytes = _as_bytes(value)
    if raw_bytes is not None:
        size = len(raw_bytes)
        sha256 = hashlib.sha256(raw_bytes).hexdigest()
        decoded = None
        decoded_encoding = None
        for encoding in ("utf-8", "gb18030"):
            try:
                decoded = raw_bytes.decode(encoding)
                decoded_encoding = encoding
                break
            except Exception:
                pass

        if decoded is None or _is_probably_binary(decoded):
            sample = base64.b64encode(raw_bytes[:1024]).decode("ascii") if raw_bytes else ""
            return {
                "body": None,
                "bodyEncoding": "binary",
                "bodyIsBinary": True,
                "bodySizeBytes": size,
                "bodySha256": sha256,
                "bodyBase64Sample": sample,
            }

        limited, truncated = _limit_text(decoded)
        return {
            "body": limited,
            "bodyEncoding": decoded_encoding or "text",
            "bodyIsBinary": False,
            "bodySizeBytes": size,
            "bodySha256": sha256,
            "bodyTruncated": truncated,
        }

    text = _text(value)
    limited, truncated = _limit_text(text)
    return {
        "body": limited,
        "bodyEncoding": "text",
        "bodyIsBinary": bool(_is_probably_binary(text)),
        "bodySizeBytes": len(text.encode("utf-8")) if text is not None else 0,
        "bodyTruncated": truncated,
    }


def _headers(value):
    headers = _get(value, "headers", "header", default=value)
    result = {}
    if headers is None:
        return result
    if isinstance(headers, dict):
        iterable = headers.items()
    elif isinstance(headers, (list, tuple)):
        iterable = []
        for item in headers:
            if isinstance(item, dict):
                name = item.get("name") or item.get("key")
                val = item.get("value") if "value" in item else item.get("val")
                if name is not None:
                    result[str(name)] = _text(val) or ""
            elif isinstance(item, (list, tuple)) and len(item) >= 2:
                result[str(item[0])] = _text(item[1]) or ""
            elif isinstance(item, str) and ":" in item:
                name, val = item.split(":", 1)
                result[name.strip()] = val.strip()
        return result
    else:
        items = getattr(headers, "items", None)
        if callable(items):
            try:
                iterable = items()
            except Exception:
                iterable = []
        else:
            iterable = []
    for name, val in iterable:
        result[str(name)] = _text(val) or ""
    return result


def _query_items(value):
    if value is None:
        return []
    if isinstance(value, str):
        return urllib.parse.parse_qsl(value[1:] if value.startswith("?") else value, keep_blank_values=True)
    if isinstance(value, dict):
        items = []
        for key, raw in value.items():
            if isinstance(raw, (list, tuple)):
                for item in raw:
                    items.append((str(key), _text(item) or ""))
            else:
                items.append((str(key), _text(raw) or ""))
        return items
    if isinstance(value, (list, tuple)):
        items = []
        for item in value:
            if isinstance(item, dict):
                name = item.get("name") or item.get("key")
                val = item.get("value") if "value" in item else item.get("val")
                if name is not None:
                    items.append((str(name), _text(val) or ""))
            elif isinstance(item, (list, tuple)) and len(item) >= 2:
                items.append((str(item[0]), _text(item[1]) or ""))
            elif isinstance(item, str):
                items.extend(urllib.parse.parse_qsl(item[1:] if item.startswith("?") else item, keep_blank_values=True))
        return items
    return []


def _query_string(value):
    items = _query_items(value)
    return urllib.parse.urlencode(items, doseq=True) if items else None


def _queries_record(value):
    result = {}
    for name, val in _query_items(value):
        if name in result:
            existing = result[name]
            if isinstance(existing, list):
                existing.append(val)
            else:
                result[name] = [existing, val]
        else:
            result[name] = val
    return result


def _path_only(path):
    text = _text(path)
    if not text:
        return None
    if "://" in text:
        try:
            parsed = urllib.parse.urlsplit(text)
            return parsed.path or "/"
        except Exception:
            return text
    return text.split("?", 1)[0] or "/"


def _build_url(context, request):
    direct = _first(
        _get(context, "url", "href", "requestUrl", "fullUrl"),
        _get(request, "url", "uri", "href", "requestUrl", "fullUrl"),
    )
    direct_text = _text(direct)
    if direct_text and "://" in direct_text:
        return direct_text

    scheme = _text(_first(_get(context, "scheme"), _get(request, "scheme"))) or "http"
    host = _text(_first(_get(context, "host"), _get(request, "host")))
    port = _text(_first(_get(context, "port"), _get(request, "port")))
    path = _path_only(_first(_get(request, "path"), _get(context, "path"), direct_text)) or "/"
    query = _query_string(_first(_get(request, "queries", "query"), _get(context, "queries", "query")))

    if not host:
        return direct_text or path

    port_suffix = ""
    if port and ":" not in host and not ((scheme == "http" and port == "80") or (scheme == "https" and port == "443")):
        port_suffix = ":" + port
    url = "%s://%s%s%s" % (scheme, host, port_suffix, path if path.startswith("/") else "/" + path)
    if query:
        url += "?" + query
    return url


def _timestamp_to_iso(value):
    if value is None:
        return None
    if isinstance(value, (int, float)):
        timestamp = float(value)
        if timestamp > 100000000000:
            timestamp = timestamp / 1000.0
        try:
            return datetime.datetime.fromtimestamp(timestamp, datetime.timezone.utc).isoformat()
        except Exception:
            return _text(value)
    text = _text(value)
    if not text:
        return None
    try:
        number = float(text)
        if number > 100000000000:
            number = number / 1000.0
        if number > 1000000000:
            return datetime.datetime.fromtimestamp(number, datetime.timezone.utc).isoformat()
    except Exception:
        pass
    return text


def _context_record(context):
    if context is None:
        return {}
    return {
        "id": _text(_get(context, "id")),
        "uid": _text(_get(context, "uid")),
        "url": _text(_get(context, "url")),
        "scheme": _text(_get(context, "scheme")),
        "host": _text(_get(context, "host")),
        "port": _text(_get(context, "port")),
        "timestamp": _timestamp_to_iso(_get(context, "timestamp", "time", "startedAt", "startTime")),
    }


def _app_record(context, request=None, response=None):
    app = _first(_get(context, "app", "application"), _get(request, "app", "application"), _get(response, "app", "application"))
    return {
        "name": _text(_first(_get(app, "name", "appName"), _get(context, "appName"), _get(request, "appName"))),
        "package": _text(_first(_get(app, "package", "packageName", "bundleId"), _get(context, "packageName"), _get(request, "packageName"))),
        "process": _text(_first(_get(app, "process", "processName"), _get(context, "processName"), _get(request, "processName"))),
        "pid": _text(_first(_get(app, "pid", "processId"), _get(context, "pid", "processId"), _get(request, "pid", "processId"))),
    }


def _connection_record(context, request=None, response=None):
    connection = _first(_get(context, "connection"), _get(request, "connection"), _get(response, "connection"))
    return {
        "clientIp": _text(_first(_get(connection, "clientIp", "clientAddress"), _get(context, "clientIp", "clientAddress"))),
        "clientPort": _text(_first(_get(connection, "clientPort"), _get(context, "clientPort"))),
        "serverIp": _text(_first(_get(connection, "serverIp", "remoteAddress", "serverAddress"), _get(context, "serverIp", "remoteAddress"))),
        "serverPort": _text(_first(_get(connection, "serverPort", "remotePort"), _get(context, "serverPort", "remotePort"))),
        "tls": _text(_first(_get(connection, "tls", "ssl"), _get(context, "tls", "ssl"))),
    }


def _compact(record):
    return {key: value for key, value in record.items() if value is not None and value != {}}


def _append_event(record):
    os.makedirs(os.path.dirname(EVENTS_PATH), exist_ok=True)
    line = json.dumps(record, ensure_ascii=False, separators=(",", ":"), default=str)
    with open(EVENTS_PATH, "a", encoding="utf-8") as file:
        file.write(line + "\n")
    return line


def _post_event(record):
    receiver_url = _text(os.environ.get("REQABLE_MCP_RECEIVER_URL")) or RECEIVER_URL
    if not receiver_url:
        return False
    data = json.dumps(record, ensure_ascii=False, separators=(",", ":"), default=str).encode("utf-8")
    request = urllib.request.Request(
        receiver_url,
        data=data,
        headers={
            "content-type": "application/json; charset=utf-8",
            "x-reqable-mcp-source": "script-bridge",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=2.0) as response:
            response.read()
        return True
    except Exception:
        traceback.print_exc()
        return False


def _request_record(context, request):
    query_source = _first(_get(request, "queries", "query"), _get(context, "queries", "query"))
    body = _body_info(request)
    return _compact({
        "method": (_text(_get(request, "method", default="GET")) or "GET").upper(),
        "url": _build_url(context, request) or "",
        "scheme": _text(_first(_get(context, "scheme"), _get(request, "scheme"))),
        "host": _text(_first(_get(context, "host"), _get(request, "host"))),
        "port": _text(_first(_get(context, "port"), _get(request, "port"))),
        "path": _path_only(_first(_get(request, "path"), _get(context, "path"))),
        "query": _query_string(query_source),
        "queries": _queries_record(query_source),
        "protocol": _text(_first(_get(request, "protocol", "httpVersion"), _get(context, "protocol", "httpVersion"))),
        "headers": _headers(request),
        **body,
    })


def _response_record(context, response):
    if response is None:
        return {}
    body = _body_info(response)
    return _compact({
        "status": _get(response, "status", "statusCode", "code"),
        "code": _get(response, "code", "status", "statusCode"),
        "statusText": _text(_get(response, "statusText", "reason", "message")),
        "protocol": _text(_first(_get(response, "protocol", "httpVersion"), _get(context, "protocol", "httpVersion"))),
        "headers": _headers(response),
        **body,
    })


def _shared_get(context, key):
    shared = _get(context, "shared")
    if shared is None:
        return None
    if isinstance(shared, dict):
        return shared.get(key)
    getter = getattr(shared, "get", None)
    if callable(getter):
        try:
            return getter(key)
        except Exception:
            pass
    return _get(shared, key)


def _shared_set(context, key, value):
    shared = _get(context, "shared")
    if shared is None:
        return False
    if isinstance(shared, dict):
        shared[key] = value
        return True
    setter = getattr(shared, "set", None)
    if callable(setter):
        try:
            setter(key, value)
            return True
        except Exception:
            pass
    try:
        setattr(shared, key, value)
        return True
    except Exception:
        return False


def emit_transaction(context=None, request=None, response=None, **extra):
    started_epoch_ms = extra.get("startedEpochMs")
    duration_ms = extra.get("durationMs")
    if duration_ms is None and started_epoch_ms:
        try:
            duration_ms = max(0, _epoch_ms() - int(started_epoch_ms))
        except Exception:
            duration_ms = None

    request_record = request if isinstance(request, dict) and request.get("url") is not None else _request_record(context, request)
    response_record = _response_record(context, response)
    context_record = _context_record(context)
    started_at = _first(
        request_record.get("startedAt") if isinstance(request_record, dict) else None,
        context_record.get("timestamp"),
        extra.get("startedAt"),
        _now_iso(),
    )
    record = {
        "schema": SCHEMA,
        "type": "http-session",
        "id": _first(context_record.get("id"), context_record.get("uid")),
        "uid": context_record.get("uid"),
        "startedAt": _timestamp_to_iso(started_at),
        "endedAt": _now_iso(),
        "durationMs": duration_ms if duration_ms is not None else _first(extra.get("duration"), extra.get("elapsedMs"), _get(response, "duration", "durationMs", "elapsedMs")),
        "context": _compact(context_record),
        "app": _compact(_app_record(context, request, response)),
        "connection": _compact(_connection_record(context, request, response)),
        "request": request_record,
        "response": response_record,
    }
    clean_extra = {key: _text(value) for key, value in extra.items() if key not in ("startedAt", "startedEpochMs", "durationMs", "duration", "elapsedMs") and value is not None}
    if clean_extra:
        record["extra"] = clean_extra
    _append_event(record)
    _post_event(record)
    return record


def onRequest(context, request):
    try:
        request_record = _request_record(context, request)
        request_record["startedAt"] = _timestamp_to_iso(_get(context, "timestamp", "time", "startedAt", "startTime")) or _now_iso()
        _shared_set(context, SHARED_REQUEST_KEY, request_record)
        _shared_set(context, SHARED_STARTED_EPOCH_MS_KEY, _epoch_ms())
    except Exception:
        traceback.print_exc()
    return request


def onResponse(context, response):
    try:
        request_record = _shared_get(context, SHARED_REQUEST_KEY)
        if request_record is None:
            request_record = _request_record(context, _get(response, "request"))
        emit_transaction(context, request_record, response, startedEpochMs=_shared_get(context, SHARED_STARTED_EPOCH_MS_KEY))
    except Exception:
        traceback.print_exc()
    return response


if __name__ == "__main__":
    emit_transaction(
        {"url": "https://example.local/reqable-mcp-bridge-test", "scheme": "https", "host": "example.local", "id": "manual-test"},
        {"method": "GET", "path": "/reqable-mcp-bridge-test", "headers": {"x-source": "manual-test"}},
        {"status": 200, "headers": {"content-type": "application/json"}, "body": {"ok": True, "ts": time.time()}},
    )
    print(EVENTS_PATH)
