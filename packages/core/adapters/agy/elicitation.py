"""The bounded, non-secret subset Pan can present as an AGY form."""

import re


def choice_form(schema: object) -> dict | None:
    if not isinstance(schema, dict) or schema.get("type") != "object":
        return None
    props, required = schema.get("properties"), schema.get("required", [])
    if (not isinstance(props, dict) or not 1 <= len(props) <= 8
            or not isinstance(required, list)
            or not all(isinstance(key, str) and key in props for key in required)):
        return None
    safe = {}
    for key, field in props.items():
        if (not re.fullmatch(r"[A-Za-z][A-Za-z0-9_.-]{0,63}", key)
                or key in {"constructor", "prototype"} or not isinstance(field, dict)
                or field.get("format") or field.get("secret")):
            return None
        kind = field.get("type")
        if kind == "string":
            values = field.get("enum")
            if (not isinstance(values, list) or not 1 <= len(values) <= 12
                    or not all(isinstance(v, str) and 0 < len(v.strip()) <= 160 for v in values)
                    or len(set(values)) != len(values)):
                return None
            safe[key] = {"type": "string", "enum": values}
        elif kind == "boolean":
            safe[key] = {"type": "boolean"}
        else:
            return None
        for label in ("title", "description"):
            if isinstance(field.get(label), str):
                safe[key][label] = field[label][:500]
    return {"type": "object", "properties": safe, "required": required}


def valid_response(schema: dict, action: str, content: object) -> bool:
    if action in ("decline", "cancel"):
        return content is None
    if action != "accept" or not isinstance(content, dict):
        return False
    properties = schema["properties"]
    if set(content) - properties.keys() or set(schema["required"]) - content.keys():
        return False
    return all(
        type(value) is bool if properties[key]["type"] == "boolean" else value in properties[key]["enum"]
        for key, value in content.items()
    )
