// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { apiJson } from '../../../api/client';
import TaskSizing from '../TaskSizing';
vi.mock('../../../api/client',()=>({apiJson:vi.fn()}));

it('keeps edits and AI ordering separate from explicitly filling the parent draft',async()=>{
  Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});
  const local={candidates:[{id:'a',label:'单卡',replicas:1,gpu:1,cpu:8,memory:32},{id:'b',label:'双卡',replicas:1,gpu:2,cpu:16,memory:64}],confidence:'低',notes:[]};
  const call=vi.mocked(apiJson);
  call.mockImplementation(async path=>path.endsWith('/rank') ? {ranking:['b','a']} : local);
  const host=document.createElement('div');document.body.append(host);
  const root=createRoot(host), adopt=vi.fn(), submit=vi.fn(e=>e.preventDefault());
  const button=(text:string)=>Array.from(host.querySelectorAll('button')).find(b=>b.textContent?.includes(text))!;
  try {
    await act(async()=>root.render(createElement('form',{onSubmit:submit},createElement(TaskSizing,{onApply:adopt}))));
    expect(host.querySelectorAll('form')).toHaveLength(1);expect(call.mock.calls.map(c=>c[0])).toEqual(['/api/cloud/aliyun/task-sizing']);
    const edit=host.querySelectorAll('input')[2];
    act(()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(edit,'12');edit.dispatchEvent(new Event('input',{bubbles:true}));});
    await act(async()=>button('AI 为候选').click());
    expect(call.mock.calls[1][0]).toBe('/api/cloud/aliyun/task-sizing/rank');
    expect(host.querySelectorAll('select')[1].options[0].value).toBe('b');
    expect(adopt).not.toHaveBeenCalled();
    act(()=>button('仅填入').click());
    expect(adopt).toHaveBeenCalledWith({replicas:'1',gpu:'1',cpu:'12',memory:'32'});
    expect(call).toHaveBeenCalledTimes(2); expect(submit).not.toHaveBeenCalled();
  } finally {act(()=>root.unmount());host.remove();}
});
