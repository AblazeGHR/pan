"""Project the documented AGY ACP selectors without inventing values."""

CONFIG_IDS = {"model", "thought_level", "mode"}
MODE_VALUES = {"default", "accept-edits", "auto", "plan"}
BYPASS_MODE = "bypass"
BYPASS_LABEL = "Bypass (--dangerously-skip-permissions)"


def config_options(raw: object) -> list[dict]:
    if not isinstance(raw, list):
        raise ValueError("Invalid AGY configOptions")
    result = []
    seen = set()
    for option in raw:
        if not isinstance(option, dict) or option.get("type") != "select":
            continue
        key = option.get("id")
        if not isinstance(key, str) or key not in CONFIG_IDS:
            continue
        name, current, choices = (option.get(k) for k in ("name", "currentValue", "options"))
        if (key in seen or not isinstance(name, str) or not isinstance(current, str)
                or not isinstance(choices, list)):
            raise ValueError("Invalid AGY selector")
        seen.add(key)
        values = []
        for entry in choices:
            if not isinstance(entry, dict):
                raise ValueError("Invalid AGY selector value")
            group = entry.get("options")
            if group is not None and not isinstance(group, list):
                raise ValueError("Invalid AGY selector group")
            for choice in group if group is not None else [entry]:
                if (not isinstance(choice, dict) or not isinstance(choice.get("value"), str)
                        or not isinstance(choice.get("name"), str)):
                    raise ValueError("Invalid AGY selector value")
                if key == "mode" and choice["value"] not in MODE_VALUES:
                    continue
                values.append({k: choice[k] for k in ("value", "name", "description")
                               if isinstance(choice.get(k), str)})
        allowed = {v["value"] for v in values}
        if len(allowed) != len(values):
            raise ValueError("Duplicate AGY selector value")
        if current in allowed:
            row = {"id": key, "name": name, "currentValue": current, "options": values}
            if isinstance(option.get("description"), str):
                row["description"] = option["description"]
            result.append(row)
    return result


def find_option(options: list[dict], key: str) -> dict | None:
    return next((option for option in options if option["id"] == key), None)
