// The lamp over the home network (src/goveeLan.ts) and how goveeLamp.ts uses it, against a stand-in lamp on loopback.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { GoveeLan } from '../dist/goveeLan.js';
import { GoveeLamp } from '../dist/goveeLamp.js';
import { frameAt } from '../dist/timerLamp.js';

const ports = { command: 47103, answer: 47102 };
const lamp = { onOff: 0, brightness: 50, color: { r: 0, g: 0, b: 255 }, colorTemInKelvin: 0, got: [], deaf: false, lose: 0, slow: 0, scans: 0 };
const sock = createSocket('udp4');
sock.on('message', (buf) => {
  const { cmd, data } = JSON.parse(buf).msg;
  const say = (cmd, data) => sock.send(JSON.stringify({ msg: { cmd, data } }), ports.answer, '127.0.0.1');
  if (lamp.deaf) return;
  if (cmd === 'scan') { if (++lamp.scans > 1) { say('scan', { device: 'other', ip: '9' }); say('scan', { device: 'me', ip: '127.0.0.1' }); } return; }
  if (cmd === 'devStatus') return say('devStatus', { onOff: lamp.onOff, brightness: lamp.brightness, color: lamp.color, colorTemInKelvin: lamp.colorTemInKelvin });
  if (lamp.lose-- > 0) return;
  lamp.got.push(cmd);
  setTimeout(() => {
    if (cmd === 'turn') lamp.onOff = data.value;
    if (cmd === 'brightness') Object.assign(lamp, { brightness: data.value, onOff: 1 });
  }, lamp.slow);
});
await new Promise((r) => sock.bind(ports.command, '127.0.0.1', r));
after(() => sock.close());

const lanLamp = (mqtt = []) => {
  const l = new GoveeLamp('floor_lamp', true);
  l.lan = new GoveeLan('127.0.0.1', ports);
  l.sure = async (cmd) => { mqtt.push(cmd); };
  Object.assign(lamp, { onOff: 0, brightness: 50, color: { r: 0, g: 0, b: 255 }, got: [], deaf: false, lose: 0 });
  return l;
};
const quiet = (t) => { const errors = []; t.mock.method(console, 'error', (m) => errors.push(m)); return errors; };

test('it is found by its device id though the first scan is missed; one not there is null', async () => {
  const at = { group: '127.0.0.1', scan: ports.command, answer: ports.answer, ms: 1500 };
  assert.equal((await GoveeLan.find('me', at)).ip, '127.0.0.1');
  assert.equal(await GoveeLan.find('gone', { ...at, ms: 300 }), null);
});
test('a timer lights it directly, a lost command sent again, and nothing goes through Govee', async () => {
  const mqtt = [], l = lanLamp(mqtt);
  lamp.lose = 1;
  await l.start(frameAt(1));
  await l.paint(frameAt(0.5));
  await l.lan.status();                                 // answered after the paint before it has landed
  assert.deepEqual([lamp.onOff, lamp.brightness, lamp.got], [1, 100, ['turn', 'ptReal', 'brightness', 'ptReal']]);
  assert.deepEqual([mqtt, l.taken], [[], false]);
});
test('off, or another colour, by any route is him taking it, and it is not painted over', async () => {
  for (const change of [{ onOff: 0 }, { color: { r: 9, g: 0, b: 0 } }]) {
    const l = lanLamp();
    await l.start(frameAt(1));
    Object.assign(lamp, change, { got: [] });
    await l.paint(frameAt(0.5));
    assert.equal(l.taken, true);
    assert.deepEqual(lamp.got, []);
  }
});
test('the colour it reports after someone reads its status, its own first section\'s, is not him taking it', async () => {
  const l = lanLamp();
  await l.start(frameAt(1));
  await l.paint(frameAt(0.5));
  const [r, g, b] = frameAt(0.5)[0];
  lamp.color = { r, g, b };
  await l.paint(frameAt(0.4));
  assert.equal(l.taken, false);
});
test('a lamp slow to show a change is waited for, not given up on', async (t) => {
  const errors = quiet(t), mqtt = [], l = lanLamp(mqtt);
  lamp.slow = 900;
  await l.start(frameAt(1));
  lamp.slow = 0;
  assert.deepEqual([lamp.onOff, lamp.brightness, mqtt, errors], [1, 100, [], []]);
});
test('through Govee, off is sent only once the brightness is answered, since brightness turns the lamp on', async () => {
  const l = new GoveeLamp('floor_lamp'), before = { on: false, brightness: 50, kelvin: 0, color: {}, mode: [0x15], sections: Array(8).fill([100, 0, 0, 255]) };
  let on = true;
  l.sure = async (cmd, data) => { if (cmd === 'brightness') { await new Promise((r) => setTimeout(r, 50)); on = true; } if (cmd === 'turn') on = data.val === 1; };
  l.status = async () => ({ ...before, on });
  await l.restore(before);
  assert.equal(on, false);
});
test('when it stops answering at home, the show goes on through Govee and says so once', async (t) => {
  const errors = quiet(t), mqtt = [], l = lanLamp(mqtt);
  await l.start(frameAt(1));
  lamp.deaf = true;
  await l.paint(frameAt(0.5)); await l.paint(frameAt(0.4));
  assert.deepEqual(mqtt, ['ptReal', 'ptReal']);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /did not answer; going through Govee/);
});
test('it is put back directly and checked against a reading of the sections', async () => {
  const l = lanLamp();
  const before = { on: false, brightness: 50, kelvin: 0, color: lamp.color, mode: [0x15], sections: Array(8).fill([100, 0, 0, 255]) };
  await l.start(frameAt(1));
  lamp.got = [];
  let reads = 0;
  l.status = async () => { reads++; return { ...before, on: lamp.onOff === 1, brightness: lamp.brightness }; };
  await l.restore(before);
  assert.deepEqual([lamp.onOff, lamp.brightness, lamp.got, reads], [0, 50, ['ptReal', 'brightness', 'turn'], 1]);
});
