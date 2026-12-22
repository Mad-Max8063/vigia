import type {WeatherDashboardData} from './types/weather'

export type Mode = 'off' | 'alerts' | 'full'
type Cue = 'signature'|'layer'|'zone'|'feedback'|'storm'|'yellow'|'orange'|'red'
const rank = {green:0,yellow:1,orange:2,red:3}
export function pref(key:string) {
  try { return localStorage.getItem('vigia.'+key) } catch { return null }
}
export function save(key:string, value:string) {
  try { localStorage.setItem('vigia.'+key,value) } catch { /* private browsing */ }
}
const saved=pref('sound')
export let mode:Mode=saved==='alerts'||saved==='full'?saved:'off'
export let volume=Math.max(0,Math.min(100,Number(pref('volume')??35)))
let ctx: AudioContext | undefined
let current: AudioBufferSourceNode | undefined
let gain: GainNode | undefined
let sequence=0
let lockedUntil=0
const clips=new Map<Cue,Promise<AudioBuffer>>()
export function silence(){
  sequence++
  current?.stop()
  current=undefined
  lockedUntil=0
}
export function setVolume(n:number){
  volume=n
  save('volume',String(n))
  if(gain)gain.gain.value=n/100
}
export function unlock(){
  if(mode==='off' || !window.AudioContext)return
  ctx??=new AudioContext()
  if(ctx.state==='suspended')void ctx.resume().catch(()=>{})
}
export function setMode(next:Mode){
  silence()
  mode=next
  save('sound',next)
  unlock()
}
export async function play(cue:Cue){
  const alert=['yellow','orange','red'].includes(cue)
  if(mode==='off'||!volume||document.hidden||(!alert&&cue!=='signature'&&mode!=='full'))return
  if(!alert&&Date.now()<lockedUntil)return
  if(alert)lockedUntil=Date.now()+1500
  const ticket=++sequence
  try{
    unlock()
    const ac=ctx
    if(!ac)return
    if(!clips.has(cue))clips.set(cue,fetch('/audio/'+cue+'.wav').then(r=>r.arrayBuffer()).then(b=>ac.decodeAudioData(b)))
    const buffer=await clips.get(cue)
    if(!buffer||ticket!==sequence||document.hidden||ac.state!=='running')return
    current?.stop()
    current=ac.createBufferSource()
    gain=ac.createGain()
    gain.gain.value=volume/100
    current.buffer=buffer
    current.connect(gain).connect(ac.destination)
    current.start()
  }catch{ clips.delete(cue) }
}

export function monitor(){
  let last:WeatherDashboardData|undefined
  const sent=new Map<string,number>()
  return (data:WeatherDashboardData|null,now:number):Cue|undefined=>{
    const prev=last
    const time=Date.parse(data?.zone.observed_at??'')
    if(!data||!(time<=now+30000 && now-time<5*60000)){last=undefined;return}
    last=data
    if(!prev||prev.zone.id!==data.zone.id)return
    const gap=time-Date.parse(prev.zone.observed_at)
    if(gap<=0||gap>300000)return
    const zone=data.zone.id
    const a=data.smn_cap_alert, b=prev.smn_cap_alert
    const valid=(x:typeof a)=>x.source==='smn_cap' && (x.level==='green' ||
      (x.identifier && x.issued_at && x.issued_at<=now/1000 && x.expires_at && x.expires_at>now/1000))
    if(valid(a)&&valid(b)&&a.level!=='green'&&
      (rank[a.level]>rank[b.level]|| (a.identifier!==b.identifier && rank[a.level]===rank[b.level]))){
      const key=zone+a.level
      if(now-(sent.get(key)??0)>=300000){sent.set(key,now);return a.level}
    }
    const x=data.map_layers.lightning,y=prev.map_layers.lightning
    const complete=(g:typeof x)=>g.status==='complete'&&g.valid_files===45&&g.expected_files===45&&g.end &&
      Date.parse(g.end)<=now && now-Date.parse(g.end)<420000
    const delta=Date.parse(x.end??'')-Date.parse(y.end??'')
    if(complete(x)&&complete(y)&&delta>0&&delta<=300000&&y.flashes===0&&(x.flashes??0)>0&&
       now-(sent.get(zone)??0)>=900000){sent.set(zone,now);return 'storm'}
  }
}
