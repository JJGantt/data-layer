-- The step counter's own walking start/stop signal (CMPedometer event updates), measured to see whether it
-- says "walking" sooner than the step count does (status-hub docs/DOOR.md § Near-home trace). Each item:
-- [t received, t iOS says it happened, 'resume' | 'pause'], seconds from the chunk's start.
alter table home_trace add column pedev jsonb not null default '[]';
