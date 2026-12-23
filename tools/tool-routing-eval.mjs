// 仅导出脱敏题目和工具定义，或评分。绝不调模型、执行候选命令、读取事件日志。
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildCatalogRegistry } from '../src/tools/catalog.ts';
import { TimerStore } from '../src/wake/timer-store.ts';
import { DepsManager } from '../src/deps/manager.ts';
import { createUnifiedCommandRegistry } from '../src/commands/unified.ts';
import { createCommandTool } from '../src/commands/tool.ts';

const cases = [
  ['读 CHANGELOG.md 的前 60 行','safe_read',{path:'CHANGELOG.md',head:60}],
  ['看 logs/app.log 最后 25 行','safe_read',{path:'logs/app.log',tail:25}],
  ['列出 pkg 里的第一层目录和文件','safe_read',{path:'pkg'}],
  ['看 tmp 当前目录最近修改的 4 个条目，包括目录','safe_read',{path:'tmp',sort_by:'date_modified',limit:4}],
  ['只看 jobs 本层最新 5 个文件，排除目录','safe_read',{path:'jobs',sort_by:'date_modified',limit:5,glob:'*'}],
  ['列出 tmp 本层最新的 3 个 report_ 开头的文件','safe_read',{path:'tmp',sort_by:'date_modified',limit:3,glob:'report_*'}],
  ['找 logs 本层最大的两个 .log 文件','safe_read',{path:'logs',sort_by:'size',limit:2,glob:'*.log'}],
  ['在 src 树里按名字找 real-loop.ts','find',{path:'src',pattern:'real-loop.ts'}],
  ['递归找 outputs 下的 PNG 文件，按最新修改取前 5 个','find',{path:'outputs',pattern:'*.png',max_results:5,sort_by:'date_modified',order:'desc'}],
  ['只统计 assets 树里 .jpg 文件数量，不要路径','find',{path:'assets',pattern:'*.jpg',max_results:0}],
  ['不确定计划在哪层，按名字从 notes 递归找 plan.md','find',{path:'notes',pattern:'plan.md'}],
  ['递归找 src 下正文包含 taskTimeout 的行','grep',{path:'src',pattern:'taskTimeout'}],
  ['查 CHANGELOG.md 中提到 session 的行，只取前 8 条','grep',{path:'CHANGELOG.md',pattern:'session',max_results:8}],
  ['在 src 的 TS 文件内查 retryLimit，上下各两行','grep',{path:'src',pattern:'retryLimit',glob:'*.ts',context:2}],
  ['回忆我们约定的早课提醒时间','memory_read',{query:'早课提醒时间'}],
  ['核对本轮推荐记忆第 3 条原文','memory_read',{index:3}],
  ['看 MEMORIES/facts.md 的版本列表','memory_read',{path:'MEMORIES/facts.md',history:true}],
  ['在工作目录执行 git status --short','pwsh',{command:'git status --short'}],
  ['直接在后台运行 python render.py，完成叫我','pwsh',{command:'python render.py',runInBackground:true}],
  ['用 Node.js 执行 console.log(42)','pwsh',{lang:'node',command:'console.log(42)'}],
  ['给日志末尾另起一行追加 done，路径 notes.txt','safe_edit',{path:'notes.txt',mode:'append',new:'done'}],
  ['只新建 result.txt，内容 ok，已有就拒绝','safe_write',{path:'result.txt',content:'ok'}],
  ['原命令已转后台，停止任务 job_123_1','command',{action:'run',name:'job.stop',args:{jobId:'job_123_1'}}],
  ['查定时器 t_123_1 的完整内容','timer',{action:'list',timer_id:'t_123_1'}],
];
const dir = join(tmpdir(),'irmia-routing-fixture');
const deps = new DepsManager({dataDir:dir,probe:async name=>({
  name,status:'ready',path:name,version:'1.0',anyVersion:'1.0',source:'config',dir:null,reason:'',attempts:[],
})});
const {registry,problems} = await buildCatalogRegistry({
  dataDir:dir, deps, timers:new TimerStore({dir,fire:()=>{}}), emit:()=>{}, destructiveEnabled:true,
  jobs:()=>({callbacks:{started(){},finished(){}},jobsDir:dir}),
});
if (problems.length) throw new Error(problems.join(', '));
registry.register(createCommandTool(createUnifiedCommandRegistry({
  getLoop:()=>null,getStatus:()=>'',stopJob:()=>false,
})));
const tools = registry.listForModel({includeDestructive:true}).map(({name,description,parameters})=>({type:'function',name,description,parameters}));
const questions = cases.map(([prompt],i)=>({id:i+1,prompt}));
const key = cases.map(([,name,args],i)=>({id:i+1,name,args}));
const validShape = ({name,args})=>{
  const schema = tools.find(t=>t.name===name)?.parameters;
  return schema && args && typeof args==='object' && !Array.isArray(args)
    && (schema.required??[]).every(k=>Object.hasOwn(args,k))
    && Object.keys(args).every(k=>Object.hasOwn(schema.properties,k));
};
if (!key.every(validShape)) throw new Error('工具清单与题库不一致');
const [mode,file] = process.argv.slice(2);
if (mode==='--export') {
  console.log(JSON.stringify({instructions:'每道题独立作答，只选第一步，返回 {id,name,args}。',tools,questions}));
} else if (mode==='--score' || mode==='--check') {
  const answers = mode==='--check' ? key : JSON.parse(await readFile(file,'utf8'));
  const byId = new Map(answers.map(a=>[a.id,a]));
  if (answers.length!==byId.size || answers.some(a=>!Number.isInteger(a.id)||a.id<1||a.id>key.length)) throw new Error('重复或未知题号');
  let selected=0, matched=0;
  const review=[];
  for (const expected of key) {
    const a=byId.get(expected.id);
    if (a?.name===expected.name) {
      selected++;
      if (validShape(a) && isDeepStrictEqual(a.args,expected.args)) {
        matched++;
        continue;
      }
    }
    review.push(expected.id);
  }
  console.log(JSON.stringify({mode,total:key.length,selected,matched,review}));
} else throw new Error('使用 --export、--check 或 --score answers.json');
