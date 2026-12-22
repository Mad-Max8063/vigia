import assert from 'node:assert/strict'
import { monitor } from '../vigia-dashboard/src/sound.ts'
const t = 1_800_000_000_000
function data(min, flashes=0, level='green', zone='AEP') {
  const now = new Date(t+min*60000).toISOString()
  return {zone:{id:zone,observed_at:now},
    smn_cap_alert:{level,source:'smn_cap',identifier:'a',issued_at:t/1000-1,expires_at:t/1000+3600},
    map_layers:{lightning:{end:now,flashes,status:'complete',valid_files:45,expected_files:45}}}
}
const check=monitor()
assert.equal(check(data(0),t),undefined)
assert.equal(check(data(1,1),t+60000),'storm')
assert.equal(check(data(2,2),t+120000),undefined)
assert.equal(check(data(3,0,'yellow'),t+180000),'yellow')
assert.equal(check(data(4,0,'yellow'),t+240000),undefined)
assert.equal(check(data(5,0,'red'),t+300000),'red')
assert.equal(check(data(6,1,'orange','EZE'),t+360000),undefined)
check(null,t)
assert.equal(check(data(7,1,'red'),t+420000),undefined)
for(const mutate of [d=>d.smn_cap_alert.source='fallback',d=>d.smn_cap_alert.identifier='',d=>d.smn_cap_alert.expires_at=1]){
  const poll=monitor(),d=data(1,0,'orange')
  poll(data(0),t);mutate(d);assert.equal(poll(d,t+60000),undefined)
}
const partial=monitor(),d=data(1,1)
partial(data(0),t);d.map_layers.lightning.status='partial'
assert.equal(partial(d,t+60000),undefined)
assert.equal(partial(data(2,1),t+120000),undefined)
console.log('PASS audio transitions')
