/** Identical explicit preparations share one producer; cancellation is per consumer. */
const flights=new Map<string,{abort:AbortController;users:number;promise:Promise<void>}>()
export async function shareEconomyPreparation(key:string,signal:AbortSignal,produce:(signal:AbortSignal)=>Promise<void>):Promise<void> {
  signal.throwIfAborted()
  let flight=flights.get(key)
  if(flight?.abort.signal.aborted) {flights.delete(key);flight=undefined}
  if(!flight) {
    const abort=new AbortController()
    flight={abort,users:0,promise:Promise.resolve()}
    const current=flight
    current.promise=Promise.resolve().then(()=>produce(abort.signal)).finally(()=>{if(flights.get(key)===current)flights.delete(key)})
    flights.set(key,current)
  }
  const current=flight
  current.users++
  let abortListener:()=>void=()=>{}
  let sharedAbortListener:()=>void=()=>{}
  try {
    await Promise.race([current.promise,new Promise<never>((_,reject)=>{
      abortListener=()=>reject(signal.reason ?? new Error('Подготовка отменена'))
      sharedAbortListener=()=>reject(current.abort.signal.reason ?? new Error('Подготовка отменена'))
      signal.addEventListener('abort',abortListener,{once:true})
      current.abort.signal.addEventListener('abort',sharedAbortListener,{once:true})
      if(signal.aborted)abortListener()
      if(current.abort.signal.aborted)sharedAbortListener()
    })])
  }finally{
    signal.removeEventListener('abort',abortListener)
    current.abort.signal.removeEventListener('abort',sharedAbortListener)
    current.users--
    if(current.users===0) {
      current.abort.abort()
      if(flights.get(key)===current)flights.delete(key)
    }
  }
}
export function cancelEconomyPreparations(chatId:string) {
  for(const [key,flight] of flights) if(key.startsWith(`${chatId}:`)) {
    flight.abort.abort()
    flights.delete(key)
  }
}
