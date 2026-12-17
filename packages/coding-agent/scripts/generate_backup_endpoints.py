"""Generate backup candidates from the verified upstream OpenAPI release."""

import hashlib
import json
import sys
import zipfile
from pathlib import Path
from typing import Any

VERSION = "v2026.12.07-1"
SHA256 = "db2dbe80150d061827ae4e5a97c3f843d4df7bb3b169c9a46e10457d32a32fdd"


def _read_operations(
    paths: dict[str, dict[str, dict[str, Any]]],
) -> dict[str, dict[str, tuple[str, dict[str, Any]]]]:
    operations: dict[str, dict[str, tuple[str, dict[str, Any]]]] = {}
    for path, methods in paths.items():
        for method in ("get", "post"):
            operation = methods.get(method, {})
            service, _, action = operation.get("operationId", "").rpartition(".")
            if service.endswith(".API") and action in ("List", "Get", "Create"):
                operations.setdefault(service, {})[action] = (path, operation)
    return operations


def main() -> None:
    """Verify the input archive and write deterministic endpoint metadata."""
    archive = Path(sys.argv[1])
    with archive.open("rb") as source:
        if hashlib.file_digest(source, "sha256").hexdigest() != SHA256:
            sys.exit("Upstream backup registry archive hash mismatch.")
    candidates = {}
    with zipfile.ZipFile(archive) as specs:
        for name in sorted(specs.namelist()):
            if not name.startswith("domains/") or not name.endswith(".json"):
                continue
            spec = json.loads(specs.read(name))
            operations = _read_operations(spec["paths"])
            for service, crud in operations.items():
                if not {"List", "Get", "Create"} <= crud.keys():
                    continue
                kind = service.split(".")[-2]
                get = crud["Get"][1]
                create_form = any(
                    p["name"] == "response_format"
                    and "GET_RSP_FORMAT_FOR_CREATE"
                    in p.get("schema", {}).get("enum", [])
                    for p in get.get("parameters", [])
                )
                if kind in candidates:
                    sys.exit(f"Duplicate upstream backup kind: {kind}")
                candidates[kind] = [
                    crud["List"][0],
                    crud["Get"][0],
                    crud["Create"][0],
                    create_form,
                    service,
                ]
    output = (
        Path(__file__).resolve().parents[1]
        / "src/backup/upstream-endpoints.generated.json"
    )
    rows = ",\n".join(
        f"\t\t{json.dumps(kind)}: {json.dumps(row)}"
        for kind, row in sorted(candidates.items())
    )
    output.write_text(
        f'{{\n\t"version": "{VERSION}",\n\t"sha256": "{SHA256}",\n'
        f'\t"resources": {{\n{rows}\n\t}}\n}}\n',
        encoding="utf-8",
    )


if __name__ == "__main__":
    main()
