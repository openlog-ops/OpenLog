import { expect, it } from 'vitest';
import { compareAllocations, modelFacts } from '../allocation-assistant.js';
const nodes = ['private-node-A','private-node-B'].map(id => ({ id, ready:true,status:'Ready', usedGpu:0, cap:{gpu:16},free:{gpu:16,cpu:100,memory:100} }));
const task = {id:'private-task',name:'private-name',reason:'private-raw-log',specs:[{role:'Worker',gpu:16,cpu:10,memory:20,replicas:1,targets:[nodes[0].id],excluded:[]}]};
const snapshot = {sampledAt:'now',nodes,queue:[task],free:32,complete:{nodes:true,queue:true}};
it('保留与普通任务不冲突的节点，并在切换选项时重新核算',()=>{
 const r=compareAllocations(snapshot); expect(r.scenarios[0].nodeId).toBe(nodes[1].id);expect(r.scenarios[0].results[0].status).toBe('candidate');
 const p=compareAllocations(snapshot,{nodeId:nodes[0].id});expect(p.scenarios[0].results[0]).toMatchObject({status:'wait',conflict:true});
});
it('模拟改卡不覆盖真实规格，不外发原始标识与自由文本',()=>{
 const r=compareAllocations(snapshot,{taskId:task.id,gpu:8,focus:'private-input'}); expect(r.hypothetical).toBe(true);expect(task.specs[0].gpu).toBe(16);
 const facts=JSON.stringify(modelFacts(snapshot,r)); expect(facts).not.toContain('private-');expect(facts).toContain('Q1');expect(facts).toContain('N1');
 expect(()=>compareAllocations(snapshot,{gpu:999})).toThrow();
});
it('数据未核全时只标待核实',()=>{const r=compareAllocations({...snapshot, complete:{nodes:true,queue:false}});expect(r.reviewable).toBe(false);expect(r.scenarios.every(s=>s.results[0].status==='unknown')).toBe(true);});
