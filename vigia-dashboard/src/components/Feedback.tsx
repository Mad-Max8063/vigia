import { play } from '../sound';
import { useRef, useState, type FormEvent } from 'react';
import type { WeatherDashboardData } from '../types/weather';

export function Contacts() {
  return <div className="flex flex-wrap justify-center gap-x-4 gap-y-2 text-xs text-sky-300">
    <a href="https://wa.me/5491178263244" target="_blank" rel="noopener noreferrer">WhatsApp · +54 9 11 7826-3244</a>
    <a href="mailto:contacto@maxdevssolutions.com">contacto@maxdevssolutions.com</a>
    <a href="https://github.com/Mad-Max8063" target="_blank" rel="noopener noreferrer">GitHub · Mad-Max8063</a>
  </div>;
}

function Choices({name, label, values}: {name: string; label: string; values: string[][]}) {
  return <fieldset><legend className="mb-2 font-semibold">{label}</legend>
    <div className="flex flex-wrap gap-2">{values.map(([value, text]) =>
      <label key={value} className="cursor-pointer rounded-lg border border-slate-600 px-3 py-2 has-checked:border-sky-400 has-checked:bg-sky-400/15 has-focus-visible:ring">
        <input className="sr-only" type="radio" name={name} value={value} />{text}
      </label>)}</div>
  </fieldset>;
}

const input = 'mt-1 block w-full rounded-lg border border-slate-600 bg-slate-950 px-3 py-2 font-normal focus:border-sky-400';
export function Feedback({dashboard, direct, endpoint}: {dashboard: WeatherDashboardData; direct: boolean; endpoint: string}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [snapshot, setSnapshot] = useState({dashboard, direct, id: ''});
  const [rating, setRating] = useState(0);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState('');
  const {zone, forecast_next_6h} = snapshot.dashboard;
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || !rating) return;
    const form = new FormData(e.currentTarget);
    setBusy(true);
    setError('');
    try {
      const response = await fetch(endpoint, {
        method: 'POST', headers: {'Content-Type':'application/json'}, signal: AbortSignal.timeout(15000),
        body: JSON.stringify({
          id: snapshot.id, zone: zone.id, rating,
          useful: form.has('useful') ? form.get('useful') === 'yes' : null,
          matched: form.get('matched'), suggestion: form.get('suggestion'), issue: form.get('issue'),
          email: form.get('email') || null,
          forecast: {source: snapshot.direct ? 'open-meteo' : 'dashboard', observed_at: zone.observed_at,
            hours: (forecast_next_6h ?? []).map(({time,rain_mm,gusts_kmh,weather_code}) => ({time,rain_mm,gusts_kmh,weather_code}))},
        }),
      });
      if (response.status === 429) setError('Alcanzaste el límite de envíos. Probá más tarde.');
      else if (response.status === 403) setError('Este Preview es de solo lectura.');
      else if (response.status === 422) setError('Revisá los datos y el correo antes de volver a enviar.');
      else if (response.ok && (await response.json()).saved) { setDone(true); void play('feedback'); }
      else throw Error();
    } catch { setError('No pudimos confirmar el envío. Reintentá o escribinos por WhatsApp.'); }
    finally { setBusy(false); }
  }
  return <>
    <button type="button" aria-haspopup="dialog" className="opinion fixed right-4 bottom-4 z-[1000] flex items-center gap-2 rounded-full bg-sky-300 px-4 py-3 text-sm font-bold text-slate-950 shadow-lg hover:bg-sky-200"
      onClick={() => {
        setSnapshot({dashboard, direct, id: crypto.randomUUID()});
        setDone(false); setRating(0); setError('');
        dialog.current?.showModal();
        dialog.current?.scrollTo(0,0);
      }}>
      <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M21 13a4 4 0 0 1-4 4H9l-6 5V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4zM7 8h10M7 12h6"/></svg>
      Dejanos tu opinión
    </button>
    <dialog ref={dialog} aria-labelledby="feedback-title" onCancel={e => {if (busy) e.preventDefault();}}
      className="m-auto max-h-[90dvh] w-[min(94vw,32rem)] overflow-y-auto overscroll-contain rounded-2xl border border-slate-700 bg-[#111827] p-5 text-sm text-slate-100 shadow-xl backdrop:bg-slate-950/80">
      <div className="flex items-start justify-between">
        <div><p className="text-xs text-sky-300">VigIA beta · {zone.name}</p>
          <h2 id="feedback-title" className="mt-1 text-xl font-bold">{done ? '¡Gracias por tu opinión!' : '¿Cómo fue tu experiencia?'}</h2></div>
        <button type="button" disabled={busy} onClick={()=>dialog.current?.close()} aria-label="Cerrar opinión" className="px-3 py-1 text-xl">×</button>
      </div>
      {done ? <p role="status" className="my-5">Guardamos tu respuesta. Nos ayuda a mejorar VigIA.</p> :
      <form key={snapshot.id} onSubmit={submit} className="mt-4 grid gap-4">
        <fieldset><legend className="font-semibold">Calificación obligatoria</legend>
          <div className="flex">{[1,2,3,4,5].map(n =>
            <label key={n} className="cursor-pointer rounded px-1 text-4xl has-focus-visible:ring">
              <input type="radio" name="rating" required className="sr-only" aria-label={n+' de 5'} checked={rating===n} onChange={()=>setRating(n)}/>
              <span aria-hidden="true" className={n<=rating?'text-amber-300':'text-slate-500'}>★</span>
            </label>)}</div></fieldset>
        <Choices name="useful" label="¿Te resultó útil el pronóstico?" values={[['yes','Sí'],['no','No']]}/>
        <Choices name="matched" label="¿Coincidió con el clima en tu zona?" values={[['yes','Sí'],['partly','En parte'],['no','No'],['unknown','Todavía no sé']]}/>
        <label>¿Qué mejorarías?<textarea className={input} name="suggestion" rows={2} maxLength={800}/></label>
        <label>Reportar un error<textarea className={input} name="issue" rows={2} maxLength={800}/></label>
        <label>Correo opcional para responderte<input className={input} name="email" type="email" autoComplete="email" maxLength={254}/></label>
        <p className="text-xs leading-5 text-slate-300">Max Devs Solutions guarda tu respuesta, la zona, la fecha y el pronóstico mostrado para mejorar VigIA. Evitá incluir datos sensibles. Podés pedir que borremos tu opinión por correo.</p>
        {error && <p role="alert" className="text-amber-300">{error}</p>}
        <button disabled={busy || !rating} className="rounded-xl bg-sky-300 p-3 font-bold text-slate-950 disabled:opacity-50">{busy?'Enviando…':'Enviar opinión'}</button>
      </form>}
      <div className="mt-5 border-t border-slate-700 pt-4"><Contacts/></div>
    </dialog>
  </>;
}
