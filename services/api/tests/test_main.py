from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient

from app.main import app
from app.services.airfare_data import AIRFARE_DATA, _configured_airfare_data


def test_lifespan_never_starts_the_tweet_watcher_even_when_legacy_flag_is_enabled(monkeypatch):
    """The worker, not FastAPI, is the sole persistent-profile owner."""
    watch = Mock()
    monkeypatch.setenv("X_TWEET_WATCH_ON_START", "true")
    monkeypatch.setattr("app.services.tweet_watcher.TweetWatcher.watch", watch)

    with TestClient(app):
        pass

    watch.assert_not_called()


def test_lifespan_releases_the_replica_connection_after_runners_stop(monkeypatch):
    client = Mock()
    monkeypatch.setattr(AIRFARE_DATA, "_remote", client)
    with TestClient(app):
        pass
    client.disconnect.assert_called_once_with()


def test_local_airfare_sync_requires_replica_configuration(monkeypatch):
    monkeypatch.setenv("AIRFARE_SYNC_ENABLED", "true")
    monkeypatch.delenv("DATABASE_URL", raising=False)
    with pytest.raises(ValueError, match="DATABASE_URL"):
        _configured_airfare_data()
