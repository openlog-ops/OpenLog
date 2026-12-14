/**
 * 受控挂载：可见性、路径归属、DataSources 拼装。
 *
 * 重点在最后一块：**DataSources 必须与 PAI 真实契约一致**。
 * 这个格式不是从文档抄的，而是从集群里在跑任务的顶层 `DataSources` 反查出来的：
 *
 *   {"DataSourceId":"","DataSourceType":"nas","MountPath":"/mnt/nas/","Options":"","Uri":"nas://…/"}
 *
 * 我们最初的实现只给了 `{Uri, MountPath, SubPath}` —— 少了 `DataSourceType`，
 * 子路径也放错了位置。那种请求体发出去要么被拒、要么挂不上盘，
 * 而「挂不上」在容器里表现为「写到本地盘」，任务结束就没了 —— 最难发现的一类错。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { initIsolatedDb } from '../../db/__tests__/helpers/isolated-db.mjs';

let handle;
let M;

beforeAll(async () => {
  handle = await initIsolatedDb();
  M = await import('../mounts.js');
});
afterAll(() => handle?.cleanup());

const user = { id: 'u1', orgId: 'o1' };

describe('可见性与字段白名单', () => {
  it('停用的不返回给申请页', async () => {
    await M.upsertMount({ id: 'm-off', name: '停用', kind: 'nas', containerPath: '/mnt/nas', enabled: false });
    const list = await M.listVisibleMounts(user);
    expect(list.map((x) => x.id)).not.toContain('m-off');
  });

  it('★对外字段不含 uri / config / credentialRef', async () => {
    await M.upsertMount({
      id: 'm-on', name: '启用', kind: 'nas',
      uri: 'nas://secret-host/path', containerPath: '/mnt/nas',
      credentialRef: 'SOME_ENV_KEY', config: { endpoint: 'secret' },
      enabled: true, writable: true,
    });
    const list = await M.listVisibleMounts(user);
    const hit = list.find((x) => x.id === 'm-on');
    expect(hit).toBeTruthy();
    for (const leaked of ['uri', 'config', 'configJson', 'credentialRef', 'credential_ref']) {
      expect(hit, leaked).not.toHaveProperty(leaked);
    }
    // 白名单字段
    expect(Object.keys(hit).sort()).toEqual(
      ['configVersion', 'containerPath', 'id', 'kind', 'name', 'writable'].sort(),
    );
  });

  it('org 范围只对本组织可见', async () => {
    await M.upsertMount({ id: 'm-org', name: '组织挂载', kind: 'nas', containerPath: '/mnt/nas',
      scopeType: 'org', scopeId: 'o1', enabled: true });
    expect((await M.listVisibleMounts({ id: 'u9', orgId: 'o2' })).map((x) => x.id)).not.toContain('m-org');
    expect((await M.listVisibleMounts({ id: 'u1', orgId: 'o1' })).map((x) => x.id)).toContain('m-org');
  });
});

describe('resolveMounts：不可用的挂载要说清原因', () => {
  it('空选择 → NO_MOUNT', async () => {
    await expect(M.resolveMounts([], user)).rejects.toMatchObject({ code: 'NO_MOUNT' });
  });

  it('不存在 → MOUNT_NOT_FOUND', async () => {
    await expect(M.resolveMounts(['no-such'], user)).rejects.toMatchObject({ code: 'MOUNT_NOT_FOUND' });
  });

  it('已停用 → MOUNT_DISABLED', async () => {
    await expect(M.resolveMounts(['m-off'], user)).rejects.toMatchObject({ code: 'MOUNT_DISABLED' });
  });

  it('只读挂载不能当输出目录 → MOUNT_READONLY', async () => {
    await M.upsertMount({ id: 'm-ro', name: '只读', kind: 'nas', containerPath: '/mnt/ro',
      enabled: true, writable: false });
    await expect(M.resolveMounts(['m-ro'], user, { requireWritable: true }))
      .rejects.toMatchObject({ code: 'MOUNT_READONLY' });
  });
});

describe('输出路径归属：按路径段判定', () => {
  const mounts = [{ id: 'a', kind: 'nas', container_path: '/mnt/nas', writable: 1, name: 'A' }];

  it('挂载点之下 → 通过，相对路径正确', () => {
    const r = M.checkOutputOwnership('/mnt/nas/team/run1', mounts);
    expect(r.normalized).toBe('/mnt/nas/team/run1');
    expect(r.relative).toBe('team/run1');
  });

  it('★`/mnt/nas2` 不算 `/mnt/nas` 之下（字符串前缀误判的经典场景）', () => {
    expect(() => M.checkOutputOwnership('/mnt/nas2/x', mounts))
      .toThrowError(/必须位于/);
  });

  it('★`..` 归一化后越界要拒', () => {
    expect(() => M.checkOutputOwnership('/mnt/nas/team/../../root/x', mounts))
      .toThrowError(/必须位于/);
  });

  it('非绝对路径要拒', () => {
    expect(() => M.checkOutputOwnership('relative/path', mounts)).toThrowError(/不能为空|必须位于/);
  });

  it('★重叠挂载取最长匹配', () => {
    const two = [
      { id: 'wide', kind: 'nas', container_path: '/mnt', writable: 1, name: 'wide' },
      { id: 'deep', kind: 'nas', container_path: '/mnt/nas', writable: 1, name: 'deep' },
    ];
    expect(M.checkOutputOwnership('/mnt/nas/x', two).mount.id).toBe('deep');
  });

  it('★落在只读挂载上要拒（哪怕在授权范围内）', () => {
    const roOnly = [{ id: 'ro', kind: 'nas', container_path: '/mnt/ro', writable: 0, name: '只读' }];
    expect(() => M.checkOutputOwnership('/mnt/ro/out', roOnly))
      .toThrowError(/只读/);
  });
});

describe('★DataSources：与 PAI 真实契约逐字段对齐', () => {
  const nas = { kind: 'nas', uri: 'nas://host-mask/path', container_path: '/mnt/nas' };

  it('五个字段齐全，且类型/挂载点/URI 形态正确', () => {
    const [ds] = M.buildDataSources([nas]);
    expect(Object.keys(ds).sort()).toEqual(
      ['DataSourceId', 'DataSourceType', 'MountPath', 'Options', 'Uri'].sort(),
    );
    expect(ds.DataSourceId).toBe('');
    expect(ds.DataSourceType).toBe('nas');
    // 真实值带结尾斜杠
    expect(ds.MountPath).toBe('/mnt/nas/');
    expect(ds.Options).toBe('');
    expect(ds.Uri).toMatch(/^nas:\/\/.+\/$/);
  });

  it('★子路径拼进 Uri，不单独出现在 SubPath', () => {
    const [ds] = M.buildDataSources([nas], { inputPath: '/datasets/coco/' });
    expect(ds.Uri).toBe('nas://host-mask/path/datasets/coco/');
    expect(ds).not.toHaveProperty('SubPath');
  });

  it('OSS 本批不产出（不假装支持）', () => {
    const out = M.buildDataSources([{ kind: 'oss', uri: 'oss://b/p', container_path: '/mnt/data' }]);
    expect(out).toHaveLength(0);
  });

  it('缺 uri 或挂载点的记录被跳过（不发半条配置给 PAI）', () => {
    expect(M.buildDataSources([{ kind: 'nas', uri: '', container_path: '/mnt/nas' }])).toHaveLength(0);
    expect(M.buildDataSources([{ kind: 'nas', uri: 'nas://h/p', container_path: '' }])).toHaveLength(0);
  });

  it('多个挂载按顺序产出多条', () => {
    const out = M.buildDataSources([
      { kind: 'nas', uri: 'nas://h/a', container_path: '/mnt/nas' },
      { kind: 'nas', uri: 'nas://h/b', container_path: '/mnt/nas_data' },
    ]);
    expect(out).toHaveLength(2);
    expect(out.map((x) => x.MountPath)).toEqual(['/mnt/nas/', '/mnt/nas_data/']);
  });
});
