import { useEffect, useRef, useState } from 'react'
import {mode,volume,play,setVolume,setMode,save,pref,unlock,type Mode} from '../sound'

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

function isStandalone(): boolean {
  if (typeof window === 'undefined') return false
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    Boolean((navigator as { standalone?: boolean }).standalone)
  )
}

function isIosSafariBrowser(): boolean {
  if (typeof navigator === 'undefined') return false
  const ua = navigator.userAgent
  return /iPhone|iPad|iPod/i.test(ua) && !/CriOS|FxiOS|EdgiOS/i.test(ua)
}

export function Controls(){
  const dialog=useRef<HTMLDialogElement>(null)
  const iosDialog=useRef<HTMLDialogElement>(null)
  const [sound,change]=useState(mode)
  const [level,adjust]=useState(volume)
  const [day,toggle]=useState(pref('theme')==='day')
  const [installPrompt,setInstallPrompt]=useState<BeforeInstallPromptEvent|null>(null)
  const [installed,setInstalled]=useState(isStandalone)
  const [isIosSafari]=useState(isIosSafariBrowser)
  useEffect(()=>{
    document.documentElement.dataset.theme=day?'day':'night'
    save('theme',day?'day':'night')
  },[day])
  useEffect(()=>{
    const onGesture=()=>{void unlock()}
    window.addEventListener('pointerdown',onGesture)
    window.addEventListener('touchstart',onGesture,{passive:true})
    window.addEventListener('keydown',onGesture)
    return ()=>{
      window.removeEventListener('pointerdown',onGesture)
      window.removeEventListener('touchstart',onGesture)
      window.removeEventListener('keydown',onGesture)
    }
  },[])
  useEffect(()=>{
    const onBeforeInstall=(e:Event)=>{
      e.preventDefault()
      setInstallPrompt(e as BeforeInstallPromptEvent)
    }
    const onInstalled=()=>{
      setInstalled(true)
      setInstallPrompt(null)
    }
    window.addEventListener('beforeinstallprompt',onBeforeInstall)
    window.addEventListener('appinstalled',onInstalled)
    return ()=>{
      window.removeEventListener('beforeinstallprompt',onBeforeInstall)
      window.removeEventListener('appinstalled',onInstalled)
    }
  },[])
  const handleInstall=async()=>{
    if(installPrompt){
      await installPrompt.prompt()
      const choice=await installPrompt.userChoice
      if(choice.outcome==='accepted') setInstallPrompt(null)
      return
    }
    if(isIosSafari) iosDialog.current?.showModal()
  }
  return <div className="tools">
    {!installed && (installPrompt || isIosSafari) && (
      <button type="button" onClick={()=>void handleInstall()}>Instalar app</button>
    )}
    <button onClick={()=>toggle(!day)}>{day?'Modo noche':'Modo día'}</button>
    <button aria-haspopup="dialog" onClick={()=>dialog.current?.showModal()}>Sonido · {sound==='off'||!level?'Silencio':sound==='alerts'?'Alertas':'Completo'}</button>
    <dialog className="sound-dialog" ref={iosDialog} aria-labelledby="ios-install-title">
      <div className="flex justify-between items-center"><h2 id="ios-install-title">Instalar VigIA</h2><button onClick={()=>iosDialog.current?.close()}>Cerrar</button></div>
      <p>En iPhone o iPad, tocá el botón Compartir de Safari y elegí «Agregar a inicio» para abrir VigIA directo desde tu pantalla.</p>
    </dialog>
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
