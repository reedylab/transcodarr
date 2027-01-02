"""Guard initial schema creation and preset migration order without a live DB."""
from unittest.mock import Mock

from transcodarr_core import database


def test_fresh_database_runs_migrations_on_first_boot(monkeypatch):
    conn = Mock()
    conn.cursor.return_value.fetchone.return_value = (False,)
    monkeypatch.setattr(database, "_schema_initialized", False)
    monkeypatch.setattr(database, "_get_settings", Mock(return_value=Mock()))
    monkeypatch.setattr(database.psycopg2, "connect", Mock(return_value=conn))
    calls = []
    monkeypatch.setattr(database, "_create_schema", lambda db: calls.append(("schema", db)))
    monkeypatch.setattr(database, "_run_migrations", lambda db: calls.append(("migrate", db)))

    database.init_database()
    database.init_database()

    assert calls == [("schema", conn), ("migrate", conn)]
    conn.commit.assert_called_once()
    conn.close.assert_called_once()


def test_upgrade_adds_auto_rules_before_seeding_presets(monkeypatch):
    # Reproduce an existing installation missing only encoding_presets.
    conn = Mock()
    cursor = conn.cursor.return_value
    cursor.rowcount = 0
    events = []

    def execute(sql, *args):
        query = " ".join(sql.lower().split())
        cursor.fetchone.return_value = None
        if query.startswith("select exists"):
            exists = "encoding_presets" not in query
            cursor.fetchone.return_value = (exists,)
        if query.startswith("create table") and "encoding_presets" in query:
            events.append("table")
        if query.startswith(("create table", "alter table")) and "auto_rules" in query:
            events.append("auto_rules")

    cursor.execute.side_effect = execute
    monkeypatch.setattr(database, "_seed_default_presets", lambda cur: events.append("defaults"))
    monkeypatch.setattr(database, "_seed_auto_preset", lambda cur: events.append("extra_auto"))
    monkeypatch.setattr(database, "_ensure_hardware_presets", lambda cur: 0)

    database._run_migrations(conn)

    assert events == ["table", "auto_rules", "defaults"]
