-- Each lamp's AWS IoT topic, from the Govee app API's device list (govee-mcp bin/govee-login writes it).
-- govee_mcp publishes commands there; sync_devices.py (public API, which has no topic) never touches it.
alter table govee_devices add column if not exists iot_topic text;
