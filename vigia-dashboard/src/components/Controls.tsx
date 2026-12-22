import { useEffect, useRef, useState } from 'react'
import {mode,volume,play,setVolume,setMode,save,pref,unlock,type Mode} from '../sound'

export function Controls(){
  const dialog=useRef<HTMLDialogElement>(null)
  const [sound,change]=useState(mode)
  const [level,adjust]=useState(volume)
  const [day,toggle]=useState(pref('theme')==='day')
  useEffect(()=>{
    document.documentElement.dataset.theme=day?'day':'night'
    save('theme',day?'day':'night')
  },[day])
  useEffect(()=>{
    window.addEventListener('pointerdown',unlock)
    window.addEventListener('keydown',unlock)
    return ()=>{window.removeEventListener('pointerdown',unlock);window.removeEventListener('keydown',unlock)}
  },[])
  return <div className="tools">
    <button onClick={()=>toggle(!day)}>{day?'Modo noche':'Modo día'}</button>
    <button aria-haspopup="dialog" onClick={()=>dialog.current?.showModal()}>Sonido · {sound==='off'||!level?'Silencio':sound==='alerts'?'Alertas':'Completo'}</button>
    <dialog className="sound-dialog" ref={dialog} aria-labelledby="sound-title">
      <div className="flex justify-between items-center"><h2 id="sound-title">Sonido de VigIA</h2><button onClick={()=>dialog.current?.close()}>Listo</button></div>
      <fieldset><legend>Elegí qué escuchar</legend>
      {([['off','Silencio'],['alerts','Solo alertas oficiales del SMN'],['full','Completo · alertas, rayos y controles']] as [Mode,string][]).map(([value,label])=>
       <label key={value}><input type="radio" name="sound" value={value} checked={value===sound} onChange={()=>{setMode(value);change(value)}}/>{label}</label>)}</fieldset>
      <label>Volumen <input type="range" value={level} onChange={e=>{setVolume(+e.target.value);adjust(+e.target.value)}}/>{level}%</label>
      <button disabled={sound==='off'||!level} onClick={()=>void play('signature')}>Probar firma sonora</button>
      <p>Los avisos requieren datos verificados y la página visible. Al volver a abrirla, tocá la pantalla para habilitar el audio. No reemplazan las alertas del SMN.</p>
    </dialog>
  </div>
}
