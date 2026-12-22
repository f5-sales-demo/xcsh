"""Run the matrix against one fingerprinted installed executable."""

from __future__ import annotations

import argparse
import os
import pathlib
import platform
import shutil
import subprocess

from .common import NEGATIVE_SCENARIOS, SCENARIOS, digest, fail, write_json
from .conversation_cases import CASES
from .conversations import (
    AVAILABLE_CASES,
    STOCK_CASES,
    run_conversations,
)
from .credentials import check_live_token, load_enabled_credential
from .quota import run_quota_matrix
from .scenarios import RunOptions, ScenarioRun
from .startup import STARTUP_CASES, WIDTHS, StartupJourney
from .xc_audit_cases import configure_audit_matrix


def parse_arguments() -> tuple[argparse.ArgumentParser, argparse.Namespace]:
    """Validate the requested acceptance mode and executable."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--executable", required=True, type=pathlib.Path)
    parser.add_argument("--output", required=True, type=pathlib.Path)
    parser.add_argument(
        "--backend", required=True, choices=("deterministic", "live", "litellm")
    )
    parser.add_argument("--scenario", action="append", choices=SCENARIOS)
    parser.add_argument("--conversation-matrix", action="store_true")
    parser.add_argument(
        "--xc-audit-matrix",
        choices=("catalog", "holdout"),
        help="run the fixed audit conversation matrix",
    )
    parser.add_argument(
        "--xc-api-matrix",
        action="store_true",
        help="run the installed XC API catalog fixtures",
    )
    parser.add_argument(
        "--with-conversations",
        action="store_true",
        help="also run the deterministic conversation matrix",
    )
    parser.add_argument("--conversation-case", action="append", choices=AVAILABLE_CASES)
    parser.add_argument("--conversation-representatives", action="store_true")
    parser.add_argument(
        "--conversation-model",
        choices=("gpt-6.1-sol", "gpt-6.2-sol", "claude-haiku-5-5"),
    )
    parser.add_argument(
        "--quota-matrix",
        action="store_true",
        help="replay the installed tenant quota corpus",
    )
    parser.add_argument(
        "--quota-case", action="append", help="select a diagnostic quota conversation"
    )
    parser.add_argument(
        "--quota-model",
        choices=("gpt-6.1-sol", "gpt-6.2-sol", "claude-haiku-5-5"),
        help="use this configured LiteLLM model for controlled quota regression cases",
    )
    parser.add_argument(
        "--startup-matrix",
        action="store_true",
        help="verify startup and editor focus at 36, 76, and 120 columns",
    )
    parser.add_argument("--startup-case", action="append", choices=STARTUP_CASES)
    parser.add_argument("--columns", action="append", type=int, choices=WIDTHS)
    parser.add_argument(
        "--credential-store",
        type=pathlib.Path,
        help="read-only store for one enabled live subscription credential",
    )
    parser.add_argument(
        "--artifact-origin",
        choices=("published", "prototype", "local-build", "unverified"),
        default="unverified",
    )
    args = parser.parse_args()
    if args.xc_api_matrix:
        if args.with_conversations or args.conversation_representatives:
            parser.error("--xc-api-matrix selects its own conversation cases")
        if args.conversation_case and not all(
            name.startswith("xc-api-") for name in args.conversation_case
        ):
            parser.error("--xc-api-matrix requires XC API conversation cases")
        args.conversation_matrix = True
        args.conversation_case = args.conversation_case or [
            name for name in STOCK_CASES if name.startswith("xc-api-")
        ]
    configure_audit_matrix(parser, args)
    validate_conversation_arguments(parser, args)
    if args.quota_matrix:
        if (
            args.backend != "deterministic"
            or args.startup_matrix
            or args.scenario
            or args.credential_store
        ):
            parser.error(
                "the quota matrix uses its own synthetic F5 profile and scenario selection"
            )
        if args.quota_model and platform.system() != "Darwin":
            parser.error("run the LiteLLM quota cases on the managed Mac")
    elif args.quota_case or args.quota_model:
        parser.error("--quota-case and --quota-model require --quota-matrix")
    if args.startup_matrix and (args.backend != "deterministic" or args.scenario):
        parser.error(
            "the startup matrix uses the deterministic backend and its own scenario selection"
        )
    if not args.startup_matrix and (args.startup_case or args.columns):
        parser.error("--startup-case and --columns require --startup-matrix")
    if not args.executable.is_absolute() or not os.access(args.executable, os.X_OK):
        parser.error("--executable must be an absolute executable path")
    if args.output.exists():
        parser.error("--output must be a new directory; retain failed runs")
    with args.executable.open("rb") as binary:
        if binary.read(4) not in (
            b"\x7fELF",
            b"\xcf\xfa\xed\xfe",
            b"\xfe\xed\xfa\xcf",
            b"\xca\xfe\xba\xbe",
            b"\xbe\xba\xfe\xca",
        ):
            parser.error("--executable must be the actual ELF or Mach-O executable")
    return parser, args


def validate_conversation_arguments(
    parser: argparse.ArgumentParser, args: argparse.Namespace
) -> None:
    """Validate the conversation mode and resolve its representative selection."""
    if args.backend == "litellm" and (
        not args.conversation_matrix
        or not args.conversation_model
        or platform.system() != "Darwin"
    ):
        parser.error(
            "--backend litellm requires --conversation-matrix and --conversation-model on the managed Mac"
        )
    if args.conversation_matrix or args.with_conversations:
        if args.scenario or args.startup_matrix or args.quota_matrix:
            parser.error("conversation acceptance has its own scenario selection")
        if args.with_conversations and any(
            (
                args.backend != "deterministic",
                args.conversation_matrix,
                args.conversation_case,
                args.conversation_representatives,
                args.conversation_model,
            )
        ):
            parser.error(
                "--with-conversations includes the complete deterministic matrices"
            )
        if args.conversation_model and args.backend != "litellm":
            parser.error("--conversation-model requires --backend litellm")
        if args.conversation_case and len(set(args.conversation_case)) != len(
            args.conversation_case
        ):
            parser.error("select distinct conversation cases")
    elif (
        args.conversation_case
        or args.conversation_model
        or args.conversation_representatives
    ):
        parser.error(
            "--conversation-case and --conversation-model require --conversation-matrix"
        )
    cases = list(args.conversation_case or ())
    if args.conversation_representatives:
        cases = list(
            dict.fromkeys(
                [
                    *(name for name, case in CASES.items() if case.representative),
                    *cases,
                ]
            )
        )
    args.conversation_case = cases or None


def subscription_token(args: argparse.Namespace) -> str | None:
    """Hand off only the enabled subscription credential requested for the run."""
    if args.backend != "live":
        return None
    token = os.environ.get("OPENAI_CODEX_OAUTH_TOKEN")
    if args.credential_store:
        if token:
            fail("choose one in-memory credential source")
        token = load_enabled_credential(args.credential_store)
    check_live_token(token)
    return token


def main() -> int:
    """Run selected scenarios against one fingerprinted executable."""
    parser, args = parse_arguments()
    os.umask(0o077)
    args.output.mkdir(parents=True, mode=0o700)
    (args.output / "receipts").mkdir()
    (args.output / "private").mkdir()
    version = subprocess.run(  # noqa: S603 - validated actual executable path, no shell
        [str(args.executable), "--version"],
        capture_output=True,
        text=True,
        check=True,
        timeout=30,
    ).stdout.strip()
    fingerprint = {
        "executable": str(args.executable.resolve()),
        "version": version,
        "sha256": digest(args.executable),
        "host": platform.node(),
        "platform": platform.system(),
        "architecture": platform.machine(),
        "artifactOrigin": args.artifact_origin,
    }
    token = subscription_token(args)
    tls = args.output / "private/tls"
    tls.mkdir()
    openssl = shutil.which("openssl")
    if openssl is None:
        fail("openssl is required for loopback TLS fixtures")
    result = subprocess.run(  # noqa: S603 - resolved OpenSSL path and fixed fixture arguments, no shell
        [
            openssl,
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-days",
            "1",
            "-keyout",
            str(tls / "key.pem"),
            "-out",
            str(tls / "certificate.pem"),
            "-subj",
            "/CN=127.0.0.1",
            "-addext",
            "subjectAltName=IP:127.0.0.1",
        ],
        capture_output=True,
        check=False,
    )
    if result.returncode:
        fail("loopback TLS fixture certificate generation failed")
    selected = [
        s
        for s in (args.scenario or SCENARIOS)
        if args.backend != "live" or s not in NEGATIVE_SCENARIOS
    ]
    if len(set(selected)) != len(selected) or not selected:
        parser.error("select distinct scenarios supported by this backend")
    context_help = subprocess.run(  # noqa: S603 - resolved executable, read-only help
        [str(args.executable), "context", "--help"],
        capture_output=True,
        text=True,
        check=True,
        timeout=30,
    ).stdout
    options = RunOptions(
        args.executable,
        args.output,
        args.backend,
        fingerprint,
        tls,
        token,
        shared_profiles="--clear" in context_help.split(),
    )
    if args.quota_matrix:
        try:
            return run_quota_matrix(options, args.quota_case, args.quota_model)
        finally:
            shutil.rmtree(tls)
            (args.output / "private").rmdir()
    if args.conversation_matrix:
        try:
            return run_conversations(
                options, args.conversation_case, args.conversation_model
            )
        finally:
            shutil.rmtree(tls)
    if args.startup_matrix:
        return run_startup_matrix(
            options, args.startup_case or STARTUP_CASES, args.columns or WIDTHS
        )
    receipts = []
    for scenario in selected:
        if args.backend == "live" and scenario in NEGATIVE_SCENARIOS:
            continue
        for repetition in range(1, 3 if args.backend == "live" else 2):
            receipt = ScenarioRun(options, scenario, repetition).execute()
            receipts.append(receipt)
            print(
                scenario + " " + str(repetition) + ": " + receipt["result"], flush=True
            )
            if receipt["result"] != "pass":
                break
    passed = bool(receipts) and all(r["result"] == "pass" for r in receipts)
    write_json(
        args.output / "receipts/summary.json",
        {
            "result": "pass" if passed else "fail",
            "backend": args.backend,
            "scenarios": selected,
            "runs": len(receipts),
            "requiredConsecutivePasses": 2 if args.backend == "live" else 1,
            "fingerprint": fingerprint,
            "completeMatrix": set(selected)
            == set(
                SCENARIOS
                if args.backend == "deterministic"
                else [s for s in SCENARIOS if s not in NEGATIVE_SCENARIOS]
            ),
        },
    )
    conversation_status = (
        run_conversations(options, None, None) if args.with_conversations else 0
    )
    return 0 if passed and conversation_status == 0 else 1


def run_startup_matrix(
    options: RunOptions,
    cases: list[str] | tuple[str, ...],
    columns: list[int] | tuple[int, ...],
) -> int:
    """Bind each independent viewport to its scenario, width, and installed artifact."""
    results = []
    for case in dict.fromkeys(cases):
        for width in dict.fromkeys(columns):
            receipt = StartupJourney(options, case, width).execute()
            results.append({k: receipt[k] for k in ("scenario", "columns", "result")})
            print(f"{case} {width}: {receipt['result']}", flush=True)
    passed = all(item["result"] == "pass" for item in results)
    write_json(
        options.output / "receipts/summary.json",
        {
            "result": "pass" if passed else "fail",
            "fingerprint": options.fingerprint,
            "runs": results,
        },
    )
    return 0 if passed else 1
