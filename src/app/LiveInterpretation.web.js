import {useEffect,useRef,useState} from 'react';
import * as Speech from 'expo-speech';
import HandConstellation from '../ui/HandConstellation';
import {prepareSignTracker,drawSignLandmarks} from '../camera/landmarkTracking';
import {freshLandmarks,withTrackingTimeout} from '../camera/trackingOverlay';
import {trackingVector} from '../training/visibleTraining';
import {createSignInferenceClient} from '../training/signInferenceWorker';
import {createLiveSignRecognizer} from '../training/liveSignRecognition';
import {createLiveInterpretationCamera} from '../training/liveInterpretationCamera';
import {createLiveSignSpeech,spokenSignLabel} from '../training/liveSignSpeech';
import {spanishVoices,voiceForGender} from '../training/spanishVoices';
import {startPreparedRecognition} from '../training/preparedRecognition';
import {useLiveConversation} from '../training/useLiveConversation';
import ConversationControls from '../training/ConversationControls.web';
import VocabularyQuality from '../training/VocabularyQuality.web';
import {createLiveRecognitionStability,readRecognitionStability,saveRecognitionStability} from '../training/liveRecognitionStability';
import '../ui/theme.css';
import './LiveInterpretation.css';
import {CommunicationHeader,CommunicationIcon} from './CommunicationNav.web';
import ConversationPanel from './ConversationPanel.web';
import BrandHome from '../ui/BrandHome';

const PHASES={off:'Tu espacio para conversar',loading:'Preparando la cámara…',position:'Coloca tu cara y tus manos en el encuadre',
  ready:'Haz otra seña u oración completa, a tu ritmo.',
  tracking:'Haz la seña completa, a tu ritmo',recognizing:'Estoy reconociendo tu seña…',uncertain:'Prueba de nuevo, no encontré una coincidencia clara',
  matched:'Seña reconocida',model:'Estamos preparando las señas',error:'El reconocimiento necesita reiniciarse'};
const TIPS=['Busca buena luz','Muestra cara y manos','Haz la seña completa'];
const cameraError=error=>error.name==='NotAllowedError'?'Permite el acceso a la cámara desde el navegador y vuelve a intentarlo.':
  error.name==='NotFoundError'?'No se encontró una cámara. Conecta una y vuelve a intentarlo.':error.message||'No se pudo iniciar la cámara. Inténtalo de nuevo.';

export function LiveInterpretationSession({active,blocked,client,onBack,onOpen,children,conversationMode=false,navigate}) {
  const [visited,setVisited]=useState(active),[state,setState]=useState('off');
  const controls=useRef(null);
  useEffect(()=>{if(active)setVisited(true);},[active]);
  return <>{children}<div key="interpretation-session" style={{display:active?'contents':'none'}} hidden={!active}>
    {(visited||active)&&<LiveInterpretation client={client} onBack={onBack} active={active} blocked={blocked} controls={controls} onCameraState={setState} conversationMode={conversationMode} navigate={navigate}/>}
  </div>
    {!active&&state!=='off'&&<aside className="deaf-app li-session-status" aria-label="Cámara del intérprete activa">
      <span><i aria-hidden="true"/>Cámara del intérprete activa<small>El reconocimiento se reanuda al volver.</small></span>
      <div><button onClick={onOpen}>Volver al intérprete</button><button onClick={()=>controls.current?.stop()}>Apagar cámara</button></div>
    </aside>}
  </>;
}

export default function LiveInterpretation({client,onBack,preview=null,active=true,blocked=false,controls,onCameraState,conversationMode=false,navigate}) {
  const video=useRef(null),canvas=useRef(null),camera=useRef(null),voice=useRef(null),sync=useRef(null);
  const candidate=useRef(null),live=useRef({phase:'off'});
  const labels=useRef(new Map());
  const stabilityTracker=useRef(null),[stability,setStability]=useState([]);
  const [cameraState,setCameraState]=useState('off'),[result,setResult]=useState({phase:'off'});
  const [showCameraIntro,setShowCameraIntro]=useState(false),[videoRatio,setVideoRatio]=useState('');
  const [trackingState,setTrackingState]=useState('loading');
  const [library,setLibrary]=useState({loading:true,words:[],catalogue:[],quality:[],message:'Cargando el modelo preparado…'});
  const [error,setError]=useState(''),[voiceError,setVoiceError]=useState(''),[voiceOn,setVoiceOn]=useState(true);
  const [voices,setVoices]=useState([]),[selectedVoice,setSelectedVoice]=useState(''),[voicesLoaded,setVoicesLoaded]=useState(false);
  const voicePreference=useRef(true);
  const [dictating,setDictating]=useState(false);
  const activity=useRef({active,blocked,onCameraState,dictating});activity.current={active,blocked,onCameraState,dictating};
  const conversation=useLiveConversation({voice,catalogue:library.catalogue,onReset:()=>camera.current?.reset(),initialMode:preview?'phrases':'signs'});
  const history=conversation.history;
  const voiceSupported=typeof window!=='undefined'&&!!window.speechSynthesis&&typeof window.SpeechSynthesisUtterance==='function';
  useEffect(()=>{
    let alive=true;
    const update=result=>{
      if(!alive)return;
      live.current=result;stabilityTracker.current?.update(result);setResult(result);conversation.update(result);
      if(['tracking','recognizing','matched','uncertain','ready'].includes(result.phase))setShowCameraIntro(false);
    };
    if(voiceSupported)voice.current=createLiveSignSpeech({speech:Speech,enabled:voicePreference.current,voice:selectedVoice||undefined,
      labelForClass:id=>labels.current.get(id)||spokenSignLabel(id),
      onError:message=>{if(alive)setVoiceError(message);},onSpeak:()=>{if(alive)setVoiceError('');}});
    camera.current=createLiveInterpretationCamera({video:video.current,canvas:canvas.current,
      getMedia:constraints=>{if(!navigator.mediaDevices?.getUserMedia)throw Error('La cámara requiere HTTPS o localhost y un navegador compatible.');return navigator.mediaDevices.getUserMedia(constraints);},
      createTracker:prepareSignTracker,createInference:createSignInferenceClient,createRecognizer:createLiveSignRecognizer,
      freshLandmarks,trackingVector,draw:drawSignLandmarks,withTimeout:withTrackingTimeout,
      onResult:update,onState:state=>{if(alive){setCameraState(state);activity.current.onCameraState?.(state);}},
      onPreparation:state=>{if(alive)setTrackingState(state);},onError:error=>{if(alive)setError(cameraError(error));}});
    if(controls)controls.current=camera.current;
    // Warm both graphs while the vocabulary loads, without requesting a camera.
    void camera.current.prepare().catch(error=>{if(alive)setError(cameraError(error));});
    function prepared(data){if(!alive)return;
      labels.current=new Map((data.catalogue||[]).map(row=>[row.classId,row.displayLabel]));
      if(!data.model){stabilityTracker.current=null;setStability([]);}
      else if(stabilityTracker.current?.modelId!==data.model.id){
        stabilityTracker.current=createLiveRecognitionStability({modelId:data.model.id,classes:data.model.enabledClasses||data.model.classes||[],initial:preview?null:readRecognitionStability(),onChange:value=>{if(alive){setStability(value.rows);if(!preview)saveRecognitionStability(value);}}});
        setStability(stabilityTracker.current.snapshot().rows);
      }
      if(candidate.current?.id!==data.model?.id)conversation.reset();candidate.current=data.model;camera.current?.setModel(data.model);
      setLibrary({loading:!!data.loading,words:data.model?.enabledClasses||data.model?.classes||[],catalogue:data.catalogue||[],quality:data.quality||[],message:data.preparing?'Preparando la actualización aprobada de la biblioteca…':data.loading?'Cargando el modelo preparado…':'',error:data.error,bytes:data.bytes});
    }
    let previewTimer;
    if(preview){
      prepared({model:preview.model,catalogue:preview.catalogue,loading:false});
      const check=async()=>{if(!alive||document.hidden)return;try{
        const response=await client.rpc('deafapp_recognition_revision',{});
        if(response.error||response.data?.revision!==preview.revision||!response.data.ready)throw Error('La biblioteca cambió. Vuelve al vocabulario y abre una prueba actualizada.');
      }catch(e){if(alive){camera.current?.stop();prepared({model:null,catalogue:preview.catalogue,loading:false,error:e.message});}}};
      void check();previewTimer=setInterval(()=>void check(),2000);
    }
    else sync.current=startPreparedRecognition({client,onUpdate:prepared});
    const hidden=()=>{
      camera.current?.setSuspended(!activity.current.active||document.hidden);
      voice.current?.setEnabled(voicePreference.current&&activity.current.active&&!activity.current.dictating&&!document.hidden);
    };
    camera.current.setBlocked(activity.current.blocked);hidden();
    const leave=()=>camera.current?.stop();
    document.addEventListener('visibilitychange',hidden);window.addEventListener('pagehide',leave);
    return()=>{alive=false;stabilityTracker.current=null;clearInterval(previewTimer);sync.current?.close();camera.current?.close();voice.current?.close();if(controls)controls.current=null;camera.current=null;voice.current=null;
      document.removeEventListener('visibilitychange',hidden);window.removeEventListener('pagehide',leave);};
  },[client,voiceSupported,preview]);
  useEffect(()=>{
    camera.current?.setBlocked(blocked);
    camera.current?.setSuspended(!active||document.hidden);
    voice.current?.setEnabled(voicePreference.current&&active&&!dictating&&!document.hidden);
  },[active,blocked,dictating]);
  useEffect(()=>{
    setShowCameraIntro(cameraState==='on');
    if(cameraState!=='on')return;
    const timer=setTimeout(()=>setShowCameraIntro(false),3000);
    return()=>clearTimeout(timer);
  },[cameraState]);
  useEffect(()=>{
    const element=video.current;if(!element)return;
    const read=()=>{if(element.videoWidth&&element.videoHeight)setVideoRatio(`${element.videoWidth} / ${element.videoHeight}`);};
    element.addEventListener('loadedmetadata',read);element.addEventListener('resize',read);
    return()=>{element.removeEventListener('loadedmetadata',read);element.removeEventListener('resize',read);};
  },[]);
  useEffect(()=>{voice.current?.setVoice(selectedVoice||undefined);},[selectedVoice]);
  useEffect(()=>{
    if(!voiceSupported)return;
    let alive=true,revision=0;
    async function loadVoices(){
      const request=++revision;
      try{
        const available=spanishVoices(await Speech.getAvailableVoicesAsync());
        if(!alive||request!==revision)return;
        setVoices(available);setVoicesLoaded(true);
        setSelectedVoice(current=>available.some(row=>row.identifier===current)?current:'');
      }catch{if(alive&&request===revision){setVoices([]);setVoicesLoaded(true);}}
    }
    void loadVoices();window.speechSynthesis.addEventListener?.('voiceschanged',loadVoices);
    return()=>{alive=false;window.speechSynthesis.removeEventListener?.('voiceschanged',loadVoices);};
  },[voiceSupported]);
  function toggleVoice(){
    const next=!voicePreference.current;voicePreference.current=next;setVoiceOn(next);setVoiceError('');voice.current?.setEnabled(next&&active&&!dictating&&!document.hidden);
    if(next&&conversation.mode==='signs')voice.current?.update(live.current);
  }
  function testVoice(){voicePreference.current=true;setVoiceOn(true);setVoiceError('');voice.current?.setEnabled(true);voice.current?.preview();}
  const matched=result.phase==='matched'&&result.prediction?.accepted===true;
  const word=matched?(labels.current.get(result.prediction.classId)||spokenSignLabel(result.prediction.classId)):'';
  const running=cameraState!=='off';
  const preparing=!error&&(trackingState==='loading'||library.loading||cameraState==='starting');
  const statusText=preparing?(trackingState==='loading'?'Preparando el seguimiento de cara y manos…':library.loading?library.message:'Preparando la cámara…'):
    PHASES[result.phase]||'Preparando la interpretación…';
  const lastPhrase=[...history].reverse().find(row=>row.kind==='phrase');
  const phrases=conversation.mode==='phrases';
  const currentText=phrases?(conversation.draft.text||lastPhrase?.label||''):(matched?word:'');
  const femaleVoice=voiceForGender(voices,'female'),maleVoice=voiceForGender(voices,'male');
  const labelFor=id=>labels.current.get(id)||spokenSignLabel(id);
  const toggleCamera=()=>{setError('');if(running)camera.current?.stop();else void camera.current?.start();};
  const outputTitle=phrases?(conversation.draft.text?'Frase en construcción':currentText?'Última frase':'Aquí se forma tu frase'):
    matched?'Seña reconocida':running?'Esperando una seña':'Texto en vivo';
  const voiceHint=!voiceSupported?'Tu navegador no admite voz. El texto sigue apareciendo aquí.':
    !voiceOn?'La voz está en silencio. El texto sigue apareciendo aquí.':phrases?'La frase se lee en voz alta al terminar.':'Cada seña reconocida se lee en voz alta.';
  return <div className={`deaf-app live-interpretation${conversationMode?' li-conversation-mode':''}`}>
    {!preview&&navigate?<CommunicationHeader navigate={navigate} current={conversationMode?'conversar':'interpretar'}/>:<header className="li-nav"><BrandHome size={40}/>
      <button className="li-back" onClick={onBack}>{preview?'← Volver al vocabulario':'← Volver al inicio'}</button></header>}
    <main className="li-main">
      <div className="li-heading"><span className="li-eyebrow">{preview?'EVALUACIÓN PRIVADA · CÁMARA + FRASES':conversationMode?'DOS PERSONAS · UNA CONVERSACIÓN':'LSCh · SEÑAS A TEXTO Y VOZ'}</span><h1>{preview?'Prueba privada de interpretación':conversationMode?<>Cada persona,<br/><em>su forma de expresarse.</em></>:'Interpretar en vivo'}</h1>
        <p>{conversationMode?'Señas a texto y voz. Respuestas escritas o dictadas, en una misma pantalla.':'Haz una seña frente a la cámara. Nosotros ponemos las palabras.'}</p></div>
      <div className="li-workspace">
        <section className="li-stage" aria-label="Cámara de interpretación">
          {conversationMode&&<div className="communication-panel-title"><span className="communication-step">01</span><div><h2>Exprésate con tus manos</h2><p>Usa las señas del vocabulario habilitado.</p></div></div>}
          <div className={`li-camera${matched?' li-matched':''}${running?' li-running':''}`} style={running&&videoRatio?{'--li-ratio':videoRatio}:undefined}>
            <video ref={video} muted playsInline autoPlay aria-label="Tu cámara en vivo"/>
            <canvas ref={canvas} aria-hidden="true"/>
            {!running&&<div className="li-welcome-camera">
              <div className="li-hand" aria-hidden="true"><HandConstellation poses={['open','relaxed','soft']}/></div>
              <h2>Cuando quieras, empezamos.</h2>
              <ol className="li-steps" aria-label="Antes de empezar">{TIPS.map((tip,index)=><li key={tip}><span aria-hidden="true">{String(index+1).padStart(2,'0')}</span>{tip}</li>)}</ol>
              <button type="button" className="li-primary" onClick={toggleCamera}><CommunicationIcon name="camera" size={19}/>Activar cámara</button>
            </div>}
            <div className="li-camera-top">
              <span className={`li-camera-badge${cameraState==='on'?' li-is-on':''}`}><i aria-hidden="true"/>{cameraState==='on'?'En vivo':cameraState==='starting'?'Conectando':'Cámara apagada'}</span>
              {running&&<button type="button" className="li-stop" onClick={toggleCamera}><CommunicationIcon name="stop" size={14}/>Detener cámara</button>}
            </div>
            {running&&(currentText||showCameraIntro)&&<div className={`li-result li-camera-result${conversationMode?'':' li-camera-caption'}`} {...(conversationMode?{role:'status','aria-live':'polite','aria-atomic':true}:{'aria-hidden':true})}>
              <div className="li-current"><h2>{phrases?(conversation.draft.text?'Frase en construcción':currentText?'Última frase':'Aquí se forma tu frase'):(matched?'Esto es lo que reconocí':'Aquí aparece tu seña')}</h2>
                <p className={currentText?'li-word':'li-placeholder'}>{currentText||'Te leemos con la mirada.'}</p>
              </div>
            </div>}
          </div>
          {(running||preparing)&&<div className="li-camera-status" role="status" aria-live="polite" aria-atomic="true"><span>{statusText}</span>
            {preparing&&<div className="li-loading-bar" role="progressbar" aria-label={statusText}><i/></div>}</div>}
          {error&&<p className="li-error" role="alert">{error}</p>}
          <p className="li-privacy"><CommunicationIcon name="shield" size={16}/><span>La cámara se procesa en este dispositivo: no se graba ni se envía. Puedes apagarla cuando quieras.</span></p>
          {conversationMode&&<div className="conversation-camera-tools"><div className="li-voice"><div><strong>Leer señas con voz</strong><span>{dictating?'Voz en pausa mientras dictas':voiceOn?'Lectura activada':'Lectura silenciada'}</span></div><button disabled={!voiceSupported||dictating} aria-pressed={voiceOn} onClick={toggleVoice}>{voiceOn?'Silenciar voz':'Activar voz'}</button></div>
            {voiceError&&<p className="li-error" role="status">{voiceError}</p>}
            <details><summary>{library.loading?'Preparando vocabulario…':`Ver vocabulario habilitado (${library.words.length})`}</summary><div className="li-vocabulary">{library.loading?<p role="status">{library.message}</p>:<VocabularyQuality words={library.words} quality={library.quality} stability={stability} labels={labelFor}/>}
              {library.error&&<p className="li-error" role="alert">{library.error} <button onClick={()=>sync.current?.request()}>Reintentar</button></p>}
              {!library.loading&&!library.words.length&&!library.error&&<p>Aún no hay señas habilitadas. Puedes conversar por escrito.</p>}</div></details></div>}
        </section>
        <div hidden={!conversationMode} style={{display:conversationMode?'contents':'none'}}><ConversationPanel signedHistory={history} active={active&&conversationMode} onListeningChange={value=>{voice.current?.setEnabled(voicePreference.current&&active&&!value&&!document.hidden);setDictating(value);}} onClearSigns={conversation.clearHistory}/></div>
        <section hidden={conversationMode} style={{display:conversationMode?'none':undefined}} className="li-panel" aria-label="Texto, voz e historial de interpretación">
          <section className={`li-output${currentText?' li-has-text':''}`} aria-labelledby="li-output-title">
            <div className="li-output-head"><h2 id="li-output-title">{outputTitle}</h2>
              <button type="button" className="li-voice-switch" role="switch" aria-checked={voiceOn&&voiceSupported} disabled={!voiceSupported} onClick={toggleVoice}>
                <CommunicationIcon name={voiceOn&&voiceSupported?'volume':'mute'} size={17}/><span>{voiceOn&&voiceSupported?'Voz activada':'Voz en silencio'}</span><i aria-hidden="true"/></button></div>
            <p className="li-output-text" role="status" aria-live="polite" aria-atomic="true"><span key={currentText||'empty'} className={currentText?'li-word':'li-placeholder'}>{currentText||(running?'Te leemos con la mirada…':'Activa la cámara y haz una seña.')}</span></p>
            <p className="li-output-hint">{voiceHint}</p>
            {voiceError&&<p className="li-error" role="status">{voiceError}</p>}
          </section>
          {preview&&<div className="li-card"><ConversationControls conversation={conversation} prefix="private-conversation"/></div>}
          <section className="li-card li-history" aria-labelledby="li-history-title">
            <div className="li-card-head"><h3 id="li-history-title">En esta conversación{!!history.length&&<span className="li-count">{history.length}</span>}</h3>
              <button type="button" className="li-text-button" disabled={!history.length&&!conversation.draft.canFinish} onClick={conversation.clearHistory}>Limpiar</button></div>
            {history.length?<ol aria-label={preview?'Últimas frases y señas reconocidas':'Últimas señas y oraciones reconocidas'}>{history.map((row,index)=><li key={row.id} data-latest={index===history.length-1||undefined} data-review={row.requiresReview||undefined}>{row.label}{row.requiresReview&&<small> · Revisar</small>}</li>)}</ol>:
              <p className="li-empty">{preview?'Las frases y señas reconocidas se irán sumando aquí.':'Las señas reconocidas se irán sumando aquí, en orden.'}</p>}
          </section>
          <section className="li-card li-voice-card" aria-labelledby="li-voice-title">
            <div className="li-card-head"><h3 id="li-voice-title">Voz en español</h3></div>
            <div className="li-voice-options"><label>Elegir voz<select aria-label="Elegir voz" value={selectedVoice} disabled={!voiceSupported} onChange={event=>{setSelectedVoice(event.target.value);setVoiceError('');}}>
              <option value="">Automática del dispositivo</option>
              <option value={femaleVoice||'unavailable-female'} disabled={!femaleVoice}>Mujer{!femaleVoice?' · no disponible':''}</option>
              <option value={maleVoice||'unavailable-male'} disabled={!maleVoice}>Hombre{!maleVoice?' · no disponible':''}</option>
              {!!voices.length&&<optgroup label="Voces en español">{voices.filter(row=>row.identifier!==femaleVoice&&row.identifier!==maleVoice).map(row=><option key={row.identifier} value={row.identifier}>{row.name} · {row.language}</option>)}</optgroup>}
            </select></label><button type="button" className="li-secondary" disabled={!voiceSupported} onClick={testVoice}><CommunicationIcon name="play" size={15}/>Probar voz</button></div>
            {voiceSupported&&voicesLoaded&&(!femaleVoice||!maleVoice)&&<p className="li-voice-note">Las opciones dependen de las voces en español instaladas en tu dispositivo.{!!voices.length&&' También puedes elegir una voz por su nombre.'}</p>}
          </section>
          <details className="li-card li-vocab-card">
            <summary><span><strong>{library.loading?'Preparando biblioteca…':`${library.words.length} señas y oraciones habilitadas`}</strong><small>Mira cuáles reconoce y con qué nivel.</small></span><CommunicationIcon name="chevron" size={18}/></summary>
            <div className="li-vocabulary">{library.loading?<p role="status">{library.message}</p>:!!library.words.length&&<VocabularyQuality words={library.words} quality={library.quality} stability={stability} labels={labelFor}/>}
              {!library.loading&&!library.words.length&&!library.error&&<p>Aún no hay suficientes tomas aptas para interpretar. Puedes seguir aportando señas desde «Grabar».</p>}
              <p className="li-library-note">Reconoce las señas habilitadas de la biblioteca. La cobertura aumenta con aportes revisados y pruebas.</p></div>
          </details>
          {library.error&&<div className="li-error" role="alert">{library.error} <button onClick={()=>sync.current?.request()}>Reintentar</button></div>}
        </section>
      </div>
    </main>
  </div>;
}
