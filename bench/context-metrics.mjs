const number = value => typeof value === 'number' && Number.isFinite(value) && value >= 0
export function weightedInputTokens(usage) {
  const {inputTokens:input,cacheReadInputTokens:read,cacheCreationInputTokens:write}=usage
  if (![input,read,write].every(number) || read+write>input || usage.inputIncomplete || usage.inputEstimated) return null
  const hour=usage.cacheCreation1hInputTokens??0
  if(!number(hour) || hour>write)return null
  return input-read-write+.1*read+1.25*(write-hour)+2*hour
}
export function weightedInputCost(tokens,inputPricePer1M,auxiliaryCost) {
  return [tokens,inputPricePer1M,auxiliaryCost].every(number) ? tokens*inputPricePer1M/1e6+auxiliaryCost : null
}
export function postCompactionRepeats(executions,events) {
  if(!Array.isArray(executions)||!Array.isArray(events))return null
  const compactions=events.filter(event=>event.after<event.before).map(event=>event.at)
  const seen=new Map()
  let repeated=0
  for(const execution of [...executions].sort((a,b)=>a.at-b.at)) {
    const key=execution.key+'\n'+execution.result
    const previous=seen.get(key)
    if(previous!==undefined && compactions.some(at=>at>previous && at<=execution.at))repeated++
    seen.set(key,execution.at)
  }
  return {count:repeated,perCompaction:compactions.length?repeated/compactions.length:null,compactions:compactions.length}
}
export function compactionEconomics(ledger) {
  if(!ledger?.available)return {compaction_cost:null,cache_rewrite_cost:null,gross_context_savings:null,net_context_savings:null}
  return {compaction_cost:number(ledger.compactionCost)?ledger.compactionCost:null,cache_rewrite_cost:number(ledger.cacheRewriteCost)?ledger.cacheRewriteCost:null,gross_context_savings:number(ledger.grossSavings)?ledger.grossSavings:null,net_context_savings:!ledger.unknownCostOperations && !ledger.pendingRewrite && Number.isFinite(ledger.netSavings)?ledger.netSavings:null}
}
export function contextAcceptance(runs) {
  const reasons=[]
  const baselineRevisions=new Set(runs.filter(run=>run.agent==='baseline').map(run=>run.revision)),currentRevisions=new Set(runs.filter(run=>run.agent==='quality'||run.agent==='economy').map(run=>run.revision))
  if(baselineRevisions.size!==1 || currentRevisions.size!==1 || [...baselineRevisions,...currentRevisions].some(value=>!value) || baselineRevisions.has([...currentRevisions][0]))reasons.push('Не подтверждены разные baseline/current revisions')
  for(const mode of ['baseline','quality','economy']) {
    const samples=runs.filter(run=>run.agent===mode)
    if(!samples.length)reasons.push(`Нет режима ${mode}`)
    for(const id of ['context-cache','context-diagnostics','context-revisions'])if(!samples.some(run=>run.task===id))reasons.push(`${mode}: отсутствует ${id}`)
    for(const sample of samples) {
      if(sample.dry || sample.iterations<60 || sample.filesTouched<30 || !number(sample.iterations) || !number(sample.filesTouched))reasons.push(`${mode}/${sample.task}: не подтверждена нагрузка 60 итераций / 30 файлов`)
      if(sample.cache_hit_ratio>1)reasons.push(`${mode}/${sample.task}: cache_hit_ratio превышает 1`)
      for(const key of ['weighted_input_cost','cache_hit_ratio','overflow_errors','physical_fail','rereads'])if(!number(sample[key]))reasons.push(`${mode}/${sample.task}: нет ${key}`)
    }
  }
  const keys=mode=>runs.filter(run=>run.agent===mode).map(run=>`${run.configuration}/${run.task}/${run.repetition}`).sort()
  if(JSON.stringify(keys('baseline'))!==JSON.stringify(keys('quality')) || JSON.stringify(keys('baseline'))!==JSON.stringify(keys('economy')))reasons.push('Наборы задач и повторов не совпадают')
  if(reasons.length)return {status:'blocked',unit:'USD',reasons,checks:null}
  const aggregate=mode=> {
    const samples=runs.filter(run=>run.agent===mode),sum=key=>samples.reduce((total,run)=>total+run[key],0)
    return {success:samples.filter(run=>run.success).length/samples.length,cost:sum('weighted_input_cost'),cache:samples.reduce((total,run)=>total+run.cache_hit_ratio,0)/samples.length,overflow:sum('overflow_errors'),physical:sum('physical_fail'),rereads:sum('rereads')}
  }
  const baseline=aggregate('baseline'),quality=aggregate('quality'),economy=aggregate('economy')
  if(baseline.cost===0)return {status:'blocked',unit:'USD',reasons:['Нулевая стоимость baseline не доказывает снижение на 20%/40%'],checks:null}
  const checks={qualitySuccess:quality.success>=baseline.success,qualityCost:quality.cost<=baseline.cost*.8,qualityOverflow:quality.overflow===0&&quality.physical===0,economySuccess:economy.success>=quality.success-.02,economyCost:economy.cost<=baseline.cost*.6,economyCache:economy.cache>=.85,economyRereads:economy.rereads<=baseline.rereads*.5,economyOverflow:economy.overflow===0&&economy.physical===0}
  return {status:Object.values(checks).every(Boolean)?'passed':'failed',unit:'USD',reasons:[],checks,baseline,quality,economy}
}
