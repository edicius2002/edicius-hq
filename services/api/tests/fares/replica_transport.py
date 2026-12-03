"""In-memory replica transport for journal replay and failure tests."""

import re
from collections.abc import Callable, Mapping, Sequence
from typing import Any

import httpx

from app.services.airfare_errors import AirfareRemoteRejected, AirfareRemoteUnavailable


class FixtureAirfare:
    replica_id = "testproject.invalid"

    def __init__(self, handler: Callable[[httpx.Request], httpx.Response]):
        self._client = httpx.Client(
            base_url="https://testproject.invalid/rest/v1/",
            transport=httpx.MockTransport(handler),
            timeout=15.0,
        )

    def _request(self, method: str, path: str, **options: Any) -> Any:
        try:
            response = self._client.request(method, path, **options)
        except httpx.RequestError:
            raise AirfareRemoteUnavailable("fixture transport unavailable") from None
        if response.is_error:
            try:
                code = response.json().get("code")
            except (ValueError, AttributeError):
                code = None
            state = (
                code if isinstance(code, str) and re.fullmatch(r"[A-Z0-9]{5}", code) else "unknown"
            )
            failure = (
                AirfareRemoteUnavailable
                if response.is_server_error or response.status_code == 429
                else AirfareRemoteRejected
            )
            raise failure(f"fixture replica failure ({response.status_code}, SQLSTATE {state})")
        return response.json() if response.content else None

    def upsert(self, table: str, rows: Sequence[Mapping[str, object]], *, on_conflict: str) -> Any:
        return self._request("POST", table, json=list(rows), params={"on_conflict": on_conflict})

    def rpc(
        self, name: str, params: Mapping[str, object], *, timeout_seconds: float | None = None
    ) -> Any:
        return self._request("POST", f"rpc/{name}", json=dict(params), timeout=timeout_seconds)

    def select_all(
        self, table: str, columns: Sequence[str], *, key: str, page_size: int = 500
    ) -> list[dict[str, Any]]:
        rows: list[dict[str, Any]] = []
        while True:
            page = self._request(
                "GET",
                table,
                params={
                    "select": ",".join(columns),
                    "order": f"{key}.asc",
                    "limit": page_size,
                    "offset": len(rows),
                },
            )
            if not page:
                return rows
            rows.extend(page)

    def close(self) -> None:
        self._client.close()
