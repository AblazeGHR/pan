"""ACP content blocks for authorized, structured Pan attachments."""

from __future__ import annotations

import base64
import os
from pathlib import Path
import stat

from ...attachment_projection import SERVER_PATH_KEY


PER_ATTACHMENT = 20 * 1024 * 1024
TOTAL_ATTACHMENTS = 30 * 1024 * 1024
PROMPT_FRAME_LIMIT = 64 * 1024 * 1024
TEXT_TYPES = {"text/plain", "text/markdown", "text/csv", "application/json"}
MEDIA_TYPES = {
    "image/png": ("image", b"\x89PNG\r\n\x1a\n"),
    "image/jpeg": ("image", b"\xff\xd8\xff"),
    "audio/ogg": ("audio", b"OggS"),
    "application/pdf": ("embeddedContext", b"%PDF-"),
}


class AttachmentError(ValueError):
    """The prompt was not sent because an attachment could not be included."""


def _kind(mime: str) -> str | None:
    if mime in TEXT_TYPES:
        return "embeddedContext"
    if mime == "image/webp":
        return "image"
    if mime in {"audio/wav", "audio/x-wav", "audio/mpeg"}:
        return "audio"
    supported = MEDIA_TYPES.get(mime)
    return supported[0] if supported else None


def _mime(ref: dict) -> str:
    raw = ref.get("mimeType")
    return raw.partition(";")[0].strip().lower() if isinstance(raw, str) else ""


def validate_attachment_metadata(parts: list[dict]) -> None:
    """Reject known invalid attachments at the composer boundary."""
    total = 0
    for part in parts:
        if part["type"] != "attachment":
            continue
        if _kind(_mime(part)) is None:
            raise AttachmentError("AGY cannot include that file type. Remove the attachment or paste text.")
        size = part.get("size", 0)
        total += size
        if size > PER_ATTACHMENT or total > TOTAL_ATTACHMENTS:
            raise AttachmentError("AGY attachments exceed 20 MiB per file or 30 MiB per prompt.")


def _matches_mime(mime: str, data: bytes) -> bool:
    if mime in MEDIA_TYPES:
        return data.startswith(MEDIA_TYPES[mime][1])
    if mime == "image/webp":
        return data.startswith(b"RIFF") and data[8:12] == b"WEBP"
    if mime in {"audio/wav", "audio/x-wav"}:
        return data.startswith(b"RIFF") and data[8:12] == b"WAVE"
    if mime == "audio/mpeg":
        return data.startswith(b"ID3") or (len(data) > 1 and data[0] == 0xFF and data[1] & 0xE0 == 0xE0)
    return False


def _read_attachment(path: Path, limit: int) -> bytes:
    try:
        if not path.is_absolute() or path.resolve(strict=True) != path:
            raise AttachmentError("An AGY attachment no longer matches its registered path.")
        expected = path.stat()
        if not stat.S_ISREG(expected.st_mode):
            raise AttachmentError("AGY attachments must be regular files.")
        if expected.st_size > limit:
            raise AttachmentError("AGY attachments exceed 20 MiB per file or 30 MiB per prompt.")
        with path.open("rb") as stream:
            if not os.path.samestat(expected, os.fstat(stream.fileno())):
                raise AttachmentError("An AGY attachment changed after it was registered.")
            data = stream.read(limit + 1)
    except (OSError, RuntimeError) as exc:
        raise AttachmentError("An AGY attachment is no longer readable. Attach it again or send text only.") from exc
    if len(data) > limit:
        raise AttachmentError("AGY attachments exceed 20 MiB per file or 30 MiB per prompt.")
    return data


def prompt_content(text: str, attachments: list[dict], capabilities: dict) -> list[dict]:
    blocks = [{"type": "text", "text": text}]
    remaining = TOTAL_ATTACHMENTS
    for ref in attachments:
        raw_path, mime = ref.get(SERVER_PATH_KEY), _mime(ref)
        if not isinstance(raw_path, str) or not mime:
            raise AttachmentError("Reattach this file in Pan before sending it to AGY.")
        kind = _kind(mime)
        if kind is None or capabilities.get(kind) is not True:
            raise AttachmentError(
                "This AGY connection cannot include that file type. Remove the attachment or paste text into the message."
            )
        path = Path(raw_path)
        data = _read_attachment(path, min(PER_ATTACHMENT, remaining))
        remaining -= len(data)
        name = ref.get("displayName")
        if isinstance(name, str):
            blocks.append({"type": "text", "text": f"Attachment: {name}"})
        if mime in TEXT_TYPES:
            try:
                content = data.decode("utf-8-sig")
            except UnicodeDecodeError as exc:
                raise AttachmentError("AGY text attachments must be UTF-8. Paste the text instead.") from exc
            if "\x00" in content:
                raise AttachmentError("An AGY text attachment contains binary data.")
            start, end = ref.get("line"), ref.get("endLine")
            if type(start) is int:
                lines = content.splitlines(keepends=True)
                last = end if type(end) is int else start
                if not 1 <= start <= last <= len(lines):
                    raise AttachmentError("The selected attachment lines are no longer available.")
                content = "".join(lines[start - 1:last])
            blocks.append({"type": "resource", "resource": {
                "uri": path.as_uri(), "mimeType": mime, "text": content,
            }})
        else:
            if ref.get("line") is not None or not _matches_mime(mime, data):
                raise AttachmentError("An AGY attachment does not match its registered media type.")
            encoded = base64.b64encode(data).decode("ascii")
            if kind == "embeddedContext":
                blocks.append({"type": "resource", "resource": {
                    "uri": path.as_uri(), "mimeType": mime, "blob": encoded,
                }})
            else:
                blocks.append({"type": kind, "mimeType": mime, "data": encoded})
    return blocks
