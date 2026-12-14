/**
 * 申请单测试夹具（v3 派单后 createRequest 多了必填字段）。
 *
 * v3 要求训练申请必须带：
 *   · `mountIds`（受控挂载，且需可见+启用+writable）
 *   · `image` 或 `templateId`
 *   · `command`
 *
 * 所以凡是要建「能跑的训练申请」的测试，都得先铺一个启用的挂载。
 * 这里集中处理，避免每个文件各写一份、各踩一次「忘记建挂载」。
 */
import { upsertMount } from '../../mounts.js';

export const TEST_MOUNT_ID = 'mount-test-fixture';
export const TEST_CONTAINER_PATH = '/mnt/nas';

/** 铺一个启用的、可写的 NAS 挂载（幂等） */
export async function ensureTestMount(overrides = {}) {
  return upsertMount({
    id: TEST_MOUNT_ID,
    name: '测试挂载',
    kind: 'nas',
    uri: 'nas://test-fixture/team',
    containerPath: TEST_CONTAINER_PATH,
    scopeType: 'global',
    writable: true,
    enabled: true,
    credentialRef: 'OPENLOG_TEST_FIXTURE_CRED',
    ...overrides,
  });
}

/** 一个完整的、能通过新校验的训练申请载荷 */
export function trainingSpec(overrides = {}) {
  return {
    title: '测试训练',
    purpose: '夹具',
    replicas: 1,
    gpu: 1,
    cpu: 8,
    memory: 64,
    hours: 1,
    outputPath: `${TEST_CONTAINER_PATH}/run1`,
    mountIds: [TEST_MOUNT_ID],
    image: 'registry.local/test:latest',
    command: 'python train.py',
    ...overrides,
  };
}
