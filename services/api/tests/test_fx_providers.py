import json
from datetime import UTC, date, datetime
from decimal import Decimal
from pathlib import Path

import httpx
import pytest

FIXTURES = Path(__file__).parent / "fixtures" / "fx"
NOW = datetime(2026, 9, 29, 18, tzinfo=UTC)


@pytest.mark.parametrize("status", [404, 503])
def test_securex_maintenance_is_not_a_quote(status):
    from app.services.fx.providers import ProviderError, fetch

    def response(request):
        return httpx.Response(
            status,
            headers={"Retry-After": "7200"},
            text="<title>Ups! estamos en mantenimiento</title>" + "x" * 3000,
        )

    with (
        httpx.Client(transport=httpx.MockTransport(response)) as client,
        pytest.raises(ProviderError) as caught,
    ):
        fetch("securex", client, NOW)
    assert caught.value.code == "maintenance"
    assert caught.value.status == status
    assert caught.value.delay == 7200
    assert caught.value.body_bytes <= 1024


@pytest.mark.parametrize(
    "fixture_name",
    [
        "kambista.json",
        "tu-cambista.html",
        "securex.json",
        "cambio-seguro.html",
        "dollarhouse.html",
        "rextie.json",
        "tkambio.json",
        "bcrp.json",
        "sbs.json",
    ],
)
def test_standard_source(fixture_name):
    from app.services.fx.providers import fetch

    source = Path(fixture_name).stem

    def response(request):
        assert request.extensions["timeout"]["read"] <= 30
        if source == "rextie":
            assert request.url.params["commit"] == "false"
            assert json.loads(request.content)["source_amount"] == 1000
        return httpx.Response(200, content=(FIXTURES / fixture_name).read_bytes())

    with httpx.Client(transport=httpx.MockTransport(response)) as client:
        rows = fetch(source, client, NOW, date(2026, 9, 1), date(2026, 9, 29))
    assert len(rows) == 1
    assert rows[0].buy == Decimal("3.43")
    assert rows[0].sell == Decimal("3.46")
    assert "secret" not in json.dumps(rows[0].wire())
    if source in {"bcrp", "sbs"}:
        assert rows[0].effective_at == datetime(2026, 9, 25, 5, tzinfo=UTC)


@pytest.mark.parametrize(
    "source,body,buy,sell",
    [
        (
            "cambio-seguro",
            "<div><button><span>Quiero soles</span><div>"
            '<span class="tw:font-semibold">3.3810</span></div></button>'
            "<button><span>Quiero dólares</span><div><svg></svg>"
            '<span class="tw:font-semibold">3.4130</span></div></button></div>'
            "<p>Precio promocional S/ 3.5000</p>",
            Decimal("3.3810"),
            Decimal("3.4130"),
        ),
    ],
)
def test_current_public_quote_buttons(source, body, buy, sell):
    from app.services.fx.providers import fetch

    with httpx.Client(
        transport=httpx.MockTransport(lambda _request: httpx.Response(200, text=body))
    ) as client:
        row = fetch(source, client, NOW)[0]
    assert (row.buy, row.sell) == (buy, sell)


def test_tu_cambista_static_quote_reads_displayed_amounts_by_label():
    from app.services.fx.providers import fetch

    body = (FIXTURES / "tu-cambista-static.html").read_bytes()
    with httpx.Client(
        transport=httpx.MockTransport(lambda _: httpx.Response(200, content=body))
    ) as client:
        row = fetch("tu-cambista", client, NOW)[0]
    assert (row.buy, row.sell) == (Decimal("3.4375"), Decimal("3.4700"))


@pytest.mark.parametrize(
    "old,new",
    [
        ("tc-quote-roll", "missing-value"),
        (">Venta<", ">Compra<"),
        (">3.4375<", ">3.43 / 3.44<"),
    ],
)
def test_tu_cambista_static_quote_rejects_missing_or_ambiguous_values(old, new):
    from app.services.fx.providers import ProviderError, fetch

    body = (FIXTURES / "tu-cambista-static.html").read_text().replace(old, new, 1)
    with (
        httpx.Client(
            transport=httpx.MockTransport(lambda _: httpx.Response(200, text=body))
        ) as client,
        pytest.raises(ProviderError) as error,
    ):
        fetch("tu-cambista", client, NOW)
    assert (error.value.code, error.value.stage) == ("missing-quote", "html")


@pytest.mark.parametrize(
    "source,body",
    [
        (
            "securex",
            '<button class="hero-tab" data-mode="compra" data-rate="3.341">'
            "Compra: <strong>3.3410</strong></button>"
            '<button class="hero-tab" data-mode="compra" data-rate="3.340">'
            "Compra: <strong>3.3400</strong></button>"
            '<button class="hero-tab" data-mode="venta" data-rate="3.368">'
            "Venta: <strong>3.3680</strong></button>",
        ),
        (
            "securex",
            '<button class="hero-tab" data-mode="compra" data-rate="3.341">'
            "Compra: <strong>3.5000</strong></button>"
            '<button class="hero-tab" data-mode="venta" data-rate="3.368">'
            "Venta: <strong>3.3680</strong></button>",
        ),
        (
            "cambio-seguro",
            '<button><span>Quiero soles</span><span class="tw:font-semibold">'
            "3.3810</span></button>"
            '<button><span>Quiero dólares</span><span class="tw:font-semibold">'
            "3.4130</span></button>"
            '<button><span>Quiero dólares</span><span class="tw:font-semibold">'
            "3.4140</span></button>",
        ),
    ],
)
def test_current_quote_buttons_reject_ambiguous_rates(source, body):
    from app.services.fx.providers import ProviderError, fetch

    with (
        httpx.Client(
            transport=httpx.MockTransport(lambda _request: httpx.Response(200, text=body))
        ) as client,
        pytest.raises(ProviderError) as error,
    ):
        fetch(source, client, NOW)
    assert (error.value.code, error.value.stage) == (
        ("invalid-json", "json") if source == "securex" else ("missing-quote", "html")
    )


@pytest.mark.parametrize(
    "buy,sell", [("0", "3.5"), ("NaN", "3.5"), ("4", "3"), ("-1", "3"), ("garbage", "3")]
)
def test_invalid_rates(buy, sell):
    from app.services.fx.providers import ProviderError, fetch

    with (
        httpx.Client(
            transport=httpx.MockTransport(
                lambda r: httpx.Response(200, json={"buying_rate": buy, "selling_rate": sell})
            )
        ) as client,
        pytest.raises(ProviderError),
    ):
        fetch("tkambio", client, NOW)


@pytest.mark.parametrize(
    "status,body",
    [(403, "challenge"), (429, "wait"), (200, "<script>/_Incapsula_Resource</script>")],
)
def test_challenge_and_throttle(status, body):
    from app.services.fx.providers import ProviderError, fetch

    with (
        httpx.Client(
            transport=httpx.MockTransport(
                lambda r: httpx.Response(status, text=body, headers={"Retry-After": "1800"})
            )
        ) as client,
        pytest.raises(ProviderError) as error,
    ):
        fetch("bcrp", client, NOW)
    assert error.value.delay >= (21600 if status == 403 else 1800 if status == 429 else 900)


def test_bcrp_200_challenge_has_safe_diagnostic_metadata():
    from app.services.fx.providers import ProviderError, fetch

    body = "<script>/_Incapsula_Resource</script>"
    with (
        httpx.Client(
            transport=httpx.MockTransport(lambda _r: httpx.Response(200, text=body))
        ) as client,
        pytest.raises(ProviderError) as error,
    ):
        fetch("bcrp", client, NOW)
    assert error.value.code == "challenge-page"
    assert error.value.status == 200
    assert error.value.body_bytes == len(body)
    assert error.value.stage == "json"
    assert body not in str(error.value.__dict__)


def test_bcrp_invalid_json_is_distinguished_from_a_challenge():
    from app.services.fx.providers import ProviderError, fetch

    with (
        httpx.Client(
            transport=httpx.MockTransport(lambda _r: httpx.Response(200, text="not json"))
        ) as client,
        pytest.raises(ProviderError) as error,
    ):
        fetch("bcrp", client, NOW)
    assert (error.value.code, error.value.stage, error.value.cause) == (
        "invalid-json",
        "json",
        "JSONDecodeError",
    )


def test_kambista_invalid_json_is_distinguished_from_invalid_rate():
    from app.services.fx.providers import ProviderError, fetch

    for body, code, stage in (
        ("<html></html>", "invalid-json", "json"),
        ('{"tc":{"bid":"bad","ask":3.46},"rate":3.43,"exchange":343}', "invalid-rate", "quote"),
    ):
        with (
            httpx.Client(
                transport=httpx.MockTransport(lambda _r, body=body: httpx.Response(200, text=body))
            ) as client,
            pytest.raises(ProviderError) as error,
        ):
            fetch("kambista", client, NOW)
        assert (
            error.value.code,
            error.value.status,
            error.value.body_bytes,
            error.value.stage,
        ) == (
            code,
            200,
            len(body),
            stage,
        )
        assert body not in str(error.value.__dict__)


def test_timeout_and_size_are_bounded():
    from app.services.fx.providers import ProviderError, fetch

    for handler in [
        lambda r: httpx.Response(200, content=b"x" * 2100000),
        lambda r: (_ for _ in ()).throw(httpx.ReadTimeout("timeout")),
    ]:
        with (
            httpx.Client(transport=httpx.MockTransport(handler)) as client,
            pytest.raises(ProviderError),
        ):
            fetch("kambista", client, NOW)


def test_rextie_promotion_rejected():
    from app.services.fx.providers import ProviderError, fetch

    payload = json.loads((FIXTURES / "rextie.json").read_text())
    payload["is_preferential"] = True
    with (
        httpx.Client(
            transport=httpx.MockTransport(lambda r: httpx.Response(200, json=payload))
        ) as client,
        pytest.raises(ProviderError),
    ):
        fetch("rextie", client, NOW)


@pytest.mark.parametrize(
    "name,start,end",
    [
        ("02.Ene.97", date(1997, 1, 1), date(1997, 1, 10)),
        ("31.Dic.20", date(2020, 1, 1), date(2020, 12, 31)),
    ],
)
def test_reference_spanish_dates_and_precision(name, start, end):
    from app.services.fx.providers import fetch

    payload = json.loads((FIXTURES / "bcrp.json").read_text())
    payload["periods"] = [
        {"name": name, "values": ["3.41642857142857", "3.41992857142857", "3.416", "3.425"]}
    ]
    with httpx.Client(
        transport=httpx.MockTransport(lambda r: httpx.Response(200, json=payload))
    ) as client:
        row = fetch("bcrp", client, NOW, start, end)[0]
    assert row.buy == Decimal("3.41642857142857")
    assert row.effective_at.year == start.year


@pytest.mark.parametrize(
    "mutate",
    [
        lambda p: p["config"]["series"].reverse(),
        lambda p: p["periods"].append(p["periods"][0]),
        lambda p: p["periods"][0].update(name="25.Set.25"),
        lambda p: p["periods"][0].update(values=["3.4"]),
    ],
)
def test_reference_contract_mismatch_rejected(mutate):
    from app.services.fx.providers import ProviderError, fetch

    payload = json.loads((FIXTURES / "bcrp.json").read_text())
    mutate(payload)
    with (
        httpx.Client(
            transport=httpx.MockTransport(lambda r: httpx.Response(200, json=payload))
        ) as client,
        pytest.raises(ProviderError),
    ):
        fetch("bcrp", client, NOW, date(2026, 9, 1), date(2026, 9, 29))


def test_retry_after_date():
    from app.services.fx.providers import retry_delay

    assert retry_delay("Tue, 29 Sep 2026 19:00:00 GMT", NOW) == 3600
    assert retry_delay("999999999", NOW) == 86400


@pytest.mark.parametrize("header", ["NaN", "Infinity", "-Infinity", "1e999", "not-a-delay"])
def test_malformed_retry_after_uses_bounded_rate_limit_delay(header):
    from app.services.fx.providers import ProviderError, fetch, retry_delay

    assert retry_delay(header, NOW) == 900
    with (
        httpx.Client(
            transport=httpx.MockTransport(
                lambda request: httpx.Response(429, headers={"Retry-After": header})
            )
        ) as client,
        pytest.raises(ProviderError) as error,
    ):
        fetch("tkambio", client, NOW)
    assert str(error.value) == "rate-limited"
    assert error.value.delay == 900


@pytest.mark.parametrize(
    "section,value",
    [
        ("series_name", None),
        ("series_name", 42),
        ("period_name", None),
        ("period_name", []),
        ("config", []),
        ("series", {}),
        ("periods", {}),
        ("values", {}),
    ],
)
def test_reference_nested_json_types_are_rejected(section, value):
    from app.services.fx.providers import ProviderError, fetch

    payload = json.loads((FIXTURES / "bcrp.json").read_text())
    if section == "series_name":
        payload["config"]["series"][0]["name"] = value
    elif section == "period_name":
        payload["periods"][0]["name"] = value
    elif section == "series":
        payload["config"]["series"] = value
    elif section == "values":
        payload["periods"][0]["values"] = value
    else:
        payload[section] = value
    with (
        httpx.Client(
            transport=httpx.MockTransport(lambda request: httpx.Response(200, json=payload))
        ) as client,
        pytest.raises(ProviderError) as error,
    ):
        fetch("bcrp", client, NOW)
    assert error.value.delay == 900
    assert "None" not in str(error.value)


def test_nonobject_rextie_json_is_rejected():
    from app.services.fx.providers import ProviderError, fetch

    with (
        httpx.Client(
            transport=httpx.MockTransport(lambda request: httpx.Response(200, json=[]))
        ) as client,
        pytest.raises(ProviderError),
    ):
        fetch("rextie", client, NOW)


def test_reference_skips_a_day_the_source_published_inverted():
    """BCRPData published interbank buy 3.545 above sell 3.5442 on 21 Nov 2000."""
    from app.services.fx.providers import fetch

    payload = json.loads((FIXTURES / "bcrp.json").read_text())
    payload["periods"] = [
        {"name": "20.Nov.00", "values": ["3.543", "3.545", "3.54", "3.546"]},
        {"name": "21.Nov.00", "values": ["3.545", "3.5442", "3.54", "3.545"]},
        {"name": "22.Nov.00", "values": ["3.542", "3.544", "3.539", "3.545"]},
    ]
    with httpx.Client(
        transport=httpx.MockTransport(lambda r: httpx.Response(200, json=payload))
    ) as client:
        interbank = fetch("bcrp", client, NOW, date(2000, 1, 1), date(2000, 12, 31))
        sbs = fetch("sbs", client, NOW, date(2000, 1, 1), date(2000, 12, 31))
    assert [row.effective_at.day for row in interbank] == [20, 22]
    assert [row.effective_at.day for row in sbs] == [20, 21, 22]
