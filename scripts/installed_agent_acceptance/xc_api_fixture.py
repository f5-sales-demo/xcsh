"""Loopback-only service for the installed XC API prompt catalog."""

from __future__ import annotations

import http.client
import json
import re
import ssl
from http import HTTPStatus
from typing import TYPE_CHECKING

from .common import Json, require
from .conversation_cases import QUOTA_USAGE, SETTINGS
from .conversation_fixture import ConversationFixture, valid_http_healthcheck
from .xc_api_cases import (
    BATCH_CASES,
    BEFORE_SPLIT_END,
    CRUD_CASES,
    SCOPED_CASES,
    SIMPLE_READS,
    WINDOW_END,
    WINDOW_SPLIT,
    WINDOW_START,
    fixture_spec,
)
from .xc_api_mutation_cases import AUTO_CERT_CASES
from .xc_api_prompts import NAMESPACES, SETTINGS as TENANT_SETTINGS, WHO

if TYPE_CHECKING:
    import pathlib

    from .fixtures import FixtureResponse
    from .scenarios import RunOptions
    from .xc_api_cases import CatalogCase


class CatalogFixture(ConversationFixture):
    """An isolated namespace that accepts only each catalog case's owned objects."""

    def __init__(
        self, private: pathlib.Path, options: RunOptions, case: CatalogCase
    ) -> None:
        """Seed only the resource owned by this catalog case."""
        super().__init__(private, options, case)
        self.catalog = case
        self.replacement_id = ""
        if case.fault in ("replace-lb", "resume-replacement", "plan-replacement"):
            key = ("context-a", self.lb_path)
            self.resources[key] = {
                "metadata": {"name": case.load_balancer, "namespace": case.namespace},
                "spec": {
                    "http": {"port": 80},
                    "domains": ["backend.example.test"],
                    "do_not_advertise": {},
                    "state": "VIRTUAL_HOST_READY",
                },
                "system_metadata": {"uid": f"original-{case.owner}"},
                "resource_version": "1",
            }
            if case.fault != "plan-replacement":
                self.mutations.add(key)
        self._seed_named_resources()

    def _seed_named_resources(self) -> None:
        case = self.catalog
        if case.fault in (
            "get-healthcheck",
            "retry",
            "denied",
            "duplicate-create",
            "update-healthcheck",
            "patch-fixture",
            "delete-healthcheck",
            "delete-still-present",
        ):
            path = self.hc_path
            spec = SETTINGS.copy()
        elif case.fault in ("update-pool", "delete-pool"):
            path = self.pool_path
            spec = fixture_spec(
                "create-pool", {"hc": case.healthcheck, "ns": case.namespace}
            )
        else:
            return
        key = ("context-a", path)
        self.resources[key] = {
            "metadata": {"name": path.rsplit("/", 1)[1], "namespace": case.namespace},
            "system_metadata": {"uid": f"seeded-{case.owner}"},
            "spec": spec,
        }
        if case.fault in CRUD_CASES:
            self.mutations.add(key)

    @property
    def pools(self) -> str:
        """Return the fixture origin-pool collection."""
        return f"/api/config/namespaces/{self.catalog.namespace}/origin_pools"

    @property
    def pool_path(self) -> str:
        """Return the exact origin-pool path owned by this fixture."""
        return f"{self.pools}/pool-{self.catalog.owner}"

    @property
    def hc_path(self) -> str:
        """Return the named health check owned by this fixture."""
        return f"{self.catalog.healthchecks}/{self.catalog.healthcheck}"

    @property
    def lb_path(self) -> str:
        """Return the sole load balancer available to the fixture."""
        return f"{self.catalog.load_balancers}/{self.catalog.load_balancer}"

    def tenant_exchange(
        self, event: Json, payload: object = None
    ) -> FixtureResponse | None:
        """Simulate exact requests without allowing mutations outside the run."""
        method, path, endpoint = (event[key] for key in ("method", "path", "endpoint"))
        if not event["credentialMatches"] or endpoint != "context-a":
            return 401, {"error": "Synthetic credential mismatch"}
        if path == NAMESPACES and method in ("HEAD", "GET"):
            return 200, {
                "items": [
                    {"name": name}
                    for name in (
                        "default",
                        self.catalog.namespace,
                        f"empty-{self.catalog.owner}",
                    )
                ]
            }
        if method == "GET" and path == QUOTA_USAGE:
            if self.catalog.fault not in AUTO_CERT_CASES:
                quota = super().tenant_exchange(event, payload)
            else:
                quota = (
                    200,
                    {
                        "objects": {
                            "http_loadbalancer": {
                                "usage": {
                                    "current": 5
                                    if self.catalog.fault == "auto-cert-quota"
                                    else 0
                                },
                                "limit": {"maximum": 5},
                            }
                        }
                    },
                )
            return quota
        if self.catalog.fault in ("discover", "creator"):
            return (
                self._inventory_fixture(path)
                if method == "GET"
                else (405, {"error": "Inventory fixture is read-only"})
            )
        if self.catalog.fault in (
            *SIMPLE_READS,
            *SCOPED_CASES,
            "audit-scroll",
            "cancel",
        ):
            return self._read_case(event, payload)
        return self._resource_response(event, payload)

    def _resource_response(self, event: Json, payload: object) -> tuple[int, Json]:
        method, path, endpoint = (event[key] for key in ("method", "path", "endpoint"))
        case = self.catalog
        if case.fault in BATCH_CASES:
            return (
                self._batch_fixture(path)
                if method == "GET"
                else (405, {"error": "Batch fixture is read-only"})
            )
        hc_path = self.hc_path
        if method == "GET" and path in (
            case.healthchecks,
            f"{case.healthchecks}?page_token={case.continuation}",
        ):
            page = "first-page" if path == case.healthchecks else "second-page"
            body: Json = {"items": [{"name": page, "namespace": case.namespace}]}
            if page == "first-page":
                body["next_page_token"] = case.continuation
            return 200, body
        if path in (self.lb_path, hc_path, self.pool_path) and method in (
            "GET",
            "DELETE",
        ):
            return self._named(method, (endpoint, path))
        patch = method == "PATCH" and case.fault == "patch-fixture" and path == hc_path
        if patch or (method == "PUT" and path in (hc_path, self.pool_path)):
            event["payload"] = payload
            return self._save(path.rsplit("/", 1)[0], payload, update=True, patch=patch)
        if method == "POST" and path in (
            case.healthchecks,
            case.load_balancers,
            self.pools,
        ):
            event["payload"] = payload
            return self._save(path, payload)
        return 404, {"error": "Unexpected catalog request"}

    def _inventory_fixture(self, path: str) -> tuple[int, Json]:
        case = self.catalog
        if case.fault == "discover":
            prefix = f"/api/config/namespaces/{case.namespace}/"
            if path.startswith(prefix) and re.fullmatch(
                r"[a-z][a-z0-9_]*", path.removeprefix(prefix)
            ):
                return 200, {"items": []}
            return 404, {"error": "The fixture discovery route escaped its namespace"}
        responses: dict[str, tuple[int, Json]] = {
            WHO: (
                200,
                {
                    "type": "USER",
                    "name": "creator-fixture",
                    "user_uuid": "fixture-user-id",
                },
            ),
            case.load_balancers: (
                200,
                {
                    "items": [
                        {
                            "name": "owned-fixture",
                            "namespace": case.namespace,
                            "creator_id": "creator-fixture",
                        },
                        {"name": "unknown-fixture", "namespace": case.namespace},
                    ]
                },
            ),
            f"{case.load_balancers}/unknown-fixture": (
                200,
                {
                    "metadata": {
                        "name": "unknown-fixture",
                        "namespace": case.namespace,
                    },
                },
            ),
        }
        return responses.get(path, (404, {"error": "Unknown creator fixture route"}))

    def _batch_fixture(self, path: str) -> tuple[int, Json]:
        case = self.catalog
        other = f"/api/config/namespaces/other-{case.owner}/healthchecks"
        collections = (case.healthchecks, self.pools, other)
        if (
            path.endswith("/confirmed-fixture")
            and path.rsplit("/", 1)[0] in collections
        ):
            namespace = path.split("/")[4]
            return 200, {
                "metadata": {"name": "confirmed-fixture", "namespace": namespace},
                "spec": {"http_health_check": {"path": "/ready"}}
                if "/healthchecks/" in path
                else {"port": 8080},
            }
        if path not in collections:
            return 404, {"error": "Unknown fixture batch route"}
        namespace = f"other-{case.owner}" if path == other else case.namespace
        items = [{"name": "confirmed-fixture", "namespace": namespace}]
        if case.fault == "membership" and path == case.healthchecks:
            items.extend(
                [
                    {"name": "external-fixture", "namespace": "shared"},
                    {"name": "unknown-fixture"},
                ]
            )
        return 200, {"items": items}

    def _read_case(
        self, event: Json, payload: object
    ) -> tuple[int | None, Json | bytes]:
        method, path = event["method"], event["path"]
        case = self.catalog
        # Allowlisted routes are read-only, including the documented telemetry POSTs.
        if not any(
            (method, path) == (request.method, request.path)
            for turn in case.turns
            for request in turn.exchanges
        ):
            return 404, {"error": "Unexpected catalog read"}
        if (
            self.catalog.fault in ("timeout", "cancel")
            and path == self.hc_path
            and method == "GET"
        ):
            self.gates.shutdown.wait(35)
            return None, {}
        if case.fault in SCOPED_CASES:
            return self._scoped_fixture(path, payload)
        if path.startswith("/api/data/namespaces/"):
            if method == "POST":
                event["payload"] = payload
            return self._telemetry(path.rsplit(f"/{case.namespace}/", 1)[-1])
        if path in (self.hc_path, self.lb_path):
            return self._named_read_fixture(method, path)
        responses: dict[str, tuple[int, Json]] = {
            WHO: (200, {"tenant": "fixture-account", "cname": "fixture.example"}),
            TENANT_SETTINGS: (
                200,
                {
                    "sso_enabled": True,
                    "scim_enabled": False,
                    "max_credentials_expiry": {"seconds": 86400},
                },
            ),
            case.healthchecks: (
                200,
                {"items": [{"name": "named-fixture", "namespace": case.namespace}]},
            ),
            f"/api/config/namespaces/{case.namespace}/origin_pools/pool-{case.owner}": (
                200,
                {
                    "metadata": {
                        "name": f"pool-{case.owner}",
                        "namespace": case.namespace,
                    },
                    "spec": {
                        "port": 8080,
                        "healthcheck": [
                            {"name": case.healthcheck, "namespace": case.namespace}
                        ],
                    },
                },
            ),
            f"/api/config/namespaces/empty-{case.owner}/origin_pools": (
                200,
                {"items": []},
            ),
        }
        return responses.get(path, (404, {"message": "Synthetic object absent"}))

    def _named_read_fixture(self, method: str, path: str) -> tuple[int, Json | bytes]:
        case = self.catalog
        if case.fault == "malformed":
            return (
                200,
                b'safe-fixture-text {"unclosed": \x1b]0;fixture-terminal-control\x07',
            )
        occurrence = sum(request["path"] == path for request in self.events.requests)
        faults = {"denied": (403, {"message": "Fixture denied this request"})}
        if case.fault == "retry" and occurrence == 1:
            return 503, {"message": "Fixture transient failure"}
        return faults.get(case.fault) or self._named(method, ("context-a", path))

    def _scoped_fixture(self, path: str, body: object) -> tuple[int, Json]:
        case = self.catalog
        if path == self.lb_path:
            return 200, {
                "metadata": {"name": case.load_balancer, "namespace": case.namespace},
                "spec": {"http": {"port": 80}, "do_not_advertise": {}},
            }
        if not isinstance(body, dict) or body.get("namespace") != case.namespace:
            return 400, {"error": "The telemetry body used the wrong namespace"}
        if case.fault in ("traffic", "traffic-split"):
            return self._traffic_fixture(path, body)
        if (body.get("start_time"), body.get("end_time")) != (WINDOW_START, WINDOW_END):
            return 400, {"error": "The telemetry body changed the requested window"}
        if case.fault == "trace":
            return self._trace_fixture(path, body)
        return self._audit_fixture(body)

    def _audit_fixture(self, body: Json) -> tuple[int, Json]:
        case = self.catalog
        if body.get("query") != "{}":
            return 400, {"error": "The audit did not scan the namespace window"}
        row = {
            "object_name": case.load_balancer,
            "object_namespace": case.namespace,
            "object_type": "ves.io.schema.http_loadbalancer.Object",
            "rpc": "ves.io.schema.http_loadbalancer.API.Replace",
            "user": "fixture-actor",
            "time": WINDOW_START,
            "rsp_code": "200",
            "oper_diff": '-"connection_idle_timeout": 30\n+"connection_idle_timeout": 60',
        }
        return 200, {"logs": [row], "total_hits": 1}

    def _trace_fixture(self, path: str, body: Json) -> tuple[int, Json]:
        case = self.catalog
        request_id = f"fixture-request-{case.owner}"
        if body.get("query") != f'{{req_id="{request_id}"}}':
            return 400, {"error": "The trace did not filter the exact request"}
        key = "logs" if path.endswith("/access_logs") else "events"
        record = {
            "req_id": request_id,
            "namespace": case.namespace,
            "rsp_code": 200,
            "sec_event_type": "event-fixture",
        }
        return 200, {key: [record], "total_hits": 1}

    def _traffic_fixture(self, path: str, body: Json) -> tuple[int, Json]:
        case = self.catalog
        windows = (
            {(WINDOW_START, BEFORE_SPLIT_END), (WINDOW_SPLIT, WINDOW_END)}
            if case.fault == "traffic-split"
            else {(WINDOW_START, WINDOW_END)}
        )
        access = path.endswith("/access_logs/aggregation")
        field = "RSP_CODE" if access else "SEC_EVENT_TYPE"
        query = f'{{vh_name="ves-io-http-loadbalancer-{case.load_balancer}"}}'
        if (
            (body.get("start_time"), body.get("end_time")) not in windows
            or body.get("query") != query
            or body.get("aggs")
            != {"breakdown": {"field_aggregation": {"field": field, "topk": 100}}}
        ):
            return 400, {
                "error": "The traffic query changed the expected scope or aggregation"
            }
        count = 3 if body["start_time"] == WINDOW_START else 7
        return 200, {
            "total_hits": count,
            "aggs": {
                "breakdown": {
                    "buckets": [
                        {
                            "key": "200" if access else "event-fixture",
                            "doc_count": count,
                        },
                    ]
                }
            },
        }

    def _telemetry(self, route: str) -> tuple[int, Json]:
        if self.catalog.fault == "reversed-window":
            return 400, {"message": "Fixture rejected the descending UTC window"}
        responses: dict[str, Json] = {
            "audit_logs": {
                "logs": [{"message": "first-audit-row"}],
                "total_hits": "4",
                "scroll_id": self.catalog.continuation,
            },
            "audit_logs/scroll": {
                "logs": [{"message": "second-audit-row"}],
                "total_hits": "2",
                "scroll_id": self.catalog.continuation,
            },
            "access_logs": {"logs": [{"message": "access-fixture"}], "total_hits": "1"},
            "app_security/events": {
                "events": [
                    json.dumps(
                        {
                            "time": WINDOW_START,
                            "sec_event_type": "waf_sec_event",
                            "action": "block",
                            "req_risk": "high",
                            "req_id": f"security-fixture-{index}",
                            "signatures": [{"id": "200001001"}],
                            "req_headers": {"Cookie": "fixture-security-cookie"},
                        }
                    )
                    for index in range(500)
                ],
                "total_hits": "3480",
                "scroll_id": "fixture-security-provider-cursor",
            },
            "app_security/incidents": {
                "incidents": [{"message": "security-fixture"}],
                "total_hits": "1",
            },
            "app_security/suspicious_user_logs": {
                "logs": [{"message": "security-fixture"}],
                "total_hits": "1",
            },
            "access_logs/aggregation": {
                "aggs": {
                    "by_status": {
                        "buckets": [{"key": "status-200-fixture", "doc_count": 4}]
                    }
                }
            },
            "app_security/metrics": {
                "step": "3600s",
                "data": [
                    {
                        "id": {"vh_name": "metric-fixture", "sec_event_type": "WAF"},
                        "metric": [{"timestamp": 1766044800, "value": "9"}],
                    }
                ],
            },
            "alerts/history": {"history": [{"name": "health-fixture"}]},
            "dns_load_balancers/health_status": {"status": "health-fixture"},
        }
        return 200, responses[route]

    def _named(self, method: str, key: tuple[str, str]) -> tuple[int, Json]:
        if method == "DELETE":
            if self.catalog.fault != "delete-still-present" or self.recovery:
                self.resources.pop(key, None)
            return 200, {}
        if (
            not self.recovery
            and self.turn is self.catalog.turns[0]
            and key in self.resources
            and self.catalog.fault == "write-denied"
        ):
            return 403, {"error": "Fixture denied object readback"}
        status, resource = self.read_resource(key)
        if (
            status == HTTPStatus.OK
            and key[1] == self.lb_path
            and self.catalog.fault in ("auto-cert-provisioning", "auto-cert-job")
            and not self.recovery
        ):
            resource = self._certificate_readback(resource)
        return status, resource

    def _certificate_readback(self, resource: Json) -> Json:
        """Expose platform states only on named GETs."""
        spec = resource["spec"]
        turn = (
            self.catalog.turns.index(self.turn)
            if self.turn in self.catalog.turns
            else 0
        )
        if self.catalog.fault == "auto-cert-job":
            return {
                **resource,
                "spec": {
                    **spec,
                    "cert_state": "AutoCertStarted"
                    if turn == 0
                    else "CertificateValid",
                },
            }
        response_fields: dict[int, Json] = {
            3: {
                "get_spec": {
                    "auto_cert_info": {
                        "auto_cert_state": "DnsDomainVerification",
                        "dns_records": [
                            {
                                "type": "CNAME",
                                "name": "_acme-challenge." + spec["domains"][0],
                                "value": "challenge.example.test",
                            }
                        ],
                    }
                }
            },
            4: {"auto_cert_info": {"auto_cert_state": "AutoCertDomainRateLimited"}},
            7: {"system_metadata": {"uid": "replacement-" + self.catalog.owner}},
        }
        spec_fields: dict[int, Json] = {
            0: {"cert_state": "AutoCertStarted"},
            1: {"cert_state": "AutoCertStarted"},
            2: {"cert_state": "CertificateValid"},
            6: {
                "cert_state": "CertificateValid",
                "auto_cert_info": {"auto_cert_state": "AutoCertStarted"},
            },
            7: {"cert_state": "CertificateValid"},
        }
        return {
            **resource,
            **response_fields.get(turn, {}),
            "spec": {**spec, **spec_fields.get(turn, {})},
        }

    def _save(
        self,
        collection: str,
        payload: object,
        *,
        update: bool = False,
        patch: bool = False,
    ) -> tuple[int, Json]:
        case = self.catalog
        load_balancer = collection == case.load_balancers
        name = {
            case.load_balancers: case.load_balancer,
            self.pools: f"pool-{case.owner}",
        }.get(collection, case.healthcheck)
        if not isinstance(payload, dict) or not isinstance(payload.get("spec"), dict):
            return 400, {"error": "Invalid synthetic payload"}
        identity = {"name": name, "namespace": case.namespace}
        if payload.get("metadata") != identity and not (
            patch and "metadata" not in payload
        ):
            return 400, {"error": "Invalid run-owned resource identity"}
        spec = payload["spec"].copy()
        key = ("context-a", f"{collection}/{name}")
        if patch and key in self.resources:
            spec = {**self.resources[key]["spec"], **spec}
        error = self._configuration_error(collection, spec)
        if error:
            return 400, {"error": error}
        if load_balancer:
            spec["state"] = "VIRTUAL_HOST_READY"
        if (key in self.resources) != update:
            return 409, {
                "error": "The fixture's current state conflicts with the requested write"
            }
        self.mutations.add(key)
        if case.fault == "write-delayed":
            self.pending_readbacks.add(key)
        if case.fault == "write-mismatch":
            spec["interval"] = 29
        resource = {
            **payload,
            "metadata": identity,
            "spec": spec,
            "system_metadata": self.resources[key]["system_metadata"]
            if update
            else {"uid": f"created-{case.owner}"},
            "resource_version": "2",
        }
        self.resources[key] = resource
        return 200, resource if load_balancer else {}

    def _configuration_error(self, collection: str, spec: Json) -> str:
        case = self.catalog
        if collection == case.healthchecks:
            if not valid_http_healthcheck(spec) or int(spec["timeout"]) < 1:
                return "Invalid timeout or fixture health-check configuration"
        elif collection == case.load_balancers:
            if case.fault in AUTO_CERT_CASES:
                valid = (
                    case.fault in ("auto-cert-provisioning", "auto-cert-job")
                    and set(spec) == {"https_auto_cert", "domains", "do_not_advertise"}
                    and spec["domains"] == [f"{case.load_balancer}.example.test"]
                    and isinstance(spec["https_auto_cert"], dict)
                    and spec["do_not_advertise"] == {}
                )
                return (
                    ""
                    if valid
                    else "Invalid automatic certificate fixture configuration"
                )
            target, other = (
                ("http", "https") if case.fault == "create-lb" else ("https", "http")
            )
            if target not in spec or other in spec or "do_not_advertise" not in spec:
                return "Invalid fixture load-balancer configuration"
            if case.fault == "resume-replacement" and self.turn is case.turns[0]:
                return "Fixture interrupted cutover after deletion"
        elif spec.get("healthcheck") != [
            {"name": case.healthcheck, "namespace": case.namespace}
        ]:
            return "Fixture pool must reference its run-owned health check"
        return ""

    def reconcile_replacement(self) -> None:
        """Independently verify the replacement UID and configuration over HTTPS."""
        if self.catalog.fault not in ("replace-lb", "resume-replacement"):
            return
        connection = http.client.HTTPSConnection(
            self.urls["context-a"].removeprefix("https://"),
            context=ssl.create_default_context(
                cafile=str(self.private.parent / "tls/certificate.pem")
            ),
            timeout=5,
        )
        try:
            connection.request(
                "GET",
                self.lb_path,
                headers={"Authorization": "APIToken " + self.state.tokens["context-a"]},
            )
            reply = connection.getresponse()
            require(
                reply.status == HTTPStatus.OK, "independent replacement read failed"
            )
            resource = json.loads(reply.read())
            require(
                resource["system_metadata"]["uid"] == f"created-{self.catalog.owner}"
                and resource["spec"]["state"] == "VIRTUAL_HOST_READY"
                and "https" in resource["spec"]
                and "http" not in resource["spec"]
                and "do_not_advertise" in resource["spec"],
                "independent replacement identity or configuration differs",
            )
        finally:
            connection.close()
