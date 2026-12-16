// ISS-134 交付前真实检查（PLAN-015-v1-A1 第九节第 6 条、第十二节第 6 条）：本机开发服务（API 8700，开发库 vco，真实模式），费用 0。
// 不打开 YouTube / X、不调用模型、不用浏览器（页面上的提示由浏览器测试 tests/e2e/iss134.spec.ts 覆盖）。开发库里的 admin、你的账户和数据都不动。
// 用后端代码临时建测试超级管理员 rc-sup 和只有“权限管理 + 操作记录”的 rc-perm（角色“真实检查-权限”；初始密码只在本次运行内存里），然后：
//   ① rc-perm 依次尝试越权：给自己加超级管理员角色、重置 rc-sup 的密码、停用 rc-sup、编辑自己持有的角色、新建超出自己菜单的角色 → 都被拒，
//      rc-sup 仍能用原密码登录，操作记录正好多出对应的“被拒绝”；
//   ② rc-sup 想去掉自己的超级管理员角色、想在管理接口重置自己的密码 → 被拒；
//   ③ 恢复演练（受控流程）：rc-sup“忘了密码”——按第十二节第 6 条的步骤直接在数据库里重置（临时密码经标准输入传入，不出现在命令行参数和输出里），
//      核对旧登录作废、旧密码失效、临时密码能登录且必须先改密码、版本号增加、登录失败计数清空、有一条操作者为空的“重置管理员密码”记录；
//      再模拟“唯一的超级管理员被停用”，按同一流程启用，核对能登录、有“启用管理员”记录。
// 结束时（含出错）删除 rc-sup、rc-perm、临时角色及其登录 / 锁定记录；后台操作记录只追加，保留。
//   node tests/real/iss134_perm.mjs <结果文件.json>
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { STATUS } from './guard.mjs';
import * as H from './helpers.mjs';

const [OUT] = process.argv.slice(2);
if (!OUT) {
  console.error('用法：node tests/real/iss134_perm.mjs <结果文件.json>');
  process.exit(2);
}
const ADMIN_ORIGIN = process.env.VCO_ADMIN_SITE ?? 'http://127.0.0.1:8720';
const API = `${H.ENV.api}/admin`;
const SUP = 'rc-sup';
const PERM = 'rc-perm';
const ROLE = '真实检查-权限';
const out = { at: new Date().toISOString(), env: H.ENV.name, results: [] };
const rec = { name: 'ISS-134 后台权限：普通管理员越权都被拒、超级管理员不能去掉自己的角色或在管理接口重置自己的密码、超级管理员恢复演练（开发服务，费用 0）', steps: [] };
out.results.push(rec);
const step = (s) => {
  rec.steps.push(s);
  console.log(`· ${s}`);
};
const fail = (m) => {
  throw new Error(m);
};
const pw = () => `Rc${crypto.randomBytes(6).toString('hex')}9`;
const q1 = (q) => H.sql(q);

function cleanup() {
  H.sql(`delete from admin_users where account in ('${SUP}','${PERM}')`); // 会话、角色分配随之删除（外键 cascade）
  H.sql(`delete from admin_roles where name='${ROLE}'`);
  H.sql(`delete from admin_login_failures where account in ('${SUP}','${PERM}')`);
}

function makeAdmin(account, roleExpr) {
  const password = pw();
  H.pyRun([
    '-c',
    `import sys\nfrom sqlalchemy import select\nfrom vco import security\nfrom vco.db import session_scope\nfrom vco.ids import new_id\nfrom vco.models import AdminRole, AdminUser, AdminUserRole\nwith session_scope() as db:\n    role = ${roleExpr}\n    a = AdminUser(id=new_id("adm"), account="${account}", display_name="真实检查", password_hash=security.hash_password(sys.argv[1]), must_change_password=True)\n    db.add(a)\n    db.flush()\n    db.add(AdminUserRole(admin_id=a.id, role_id=role.id))`,
    password,
  ]);
  return password;
}

/** 后台接口客户端：带后台网站的 Origin、登录 Cookie 与防伪记号。 */
class Client {
  jar = new Map();
  async call(method, p, body) {
    const headers = { origin: ADMIN_ORIGIN, 'content-type': 'application/json', cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ') };
    const csrf = this.jar.get('vco_admin_csrf');
    if (csrf) headers['x-vco-csrf'] = decodeURIComponent(csrf);
    const r = await fetch(`${API}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const c of r.headers.getSetCookie()) {
      const [kv] = c.split(';');
      const i = kv.indexOf('=');
      this.jar.set(kv.slice(0, i), kv.slice(i + 1));
    }
    return { status: r.status, body: await r.json().catch(() => ({})) };
  }
  async login(account, password) {
    const { body: cap } = await this.call('GET', '/captcha');
    const answer = (await (await fetch(`${H.ENV.api}/dev/captcha-answer?captcha_id=${encodeURIComponent(cap.captcha_id)}`)).json()).answer;
    return this.call('POST', '/auth/login', { account, password, captcha_id: cap.captcha_id, captcha_answer: answer });
  }
}

async function signIn(account, password, change = true) {
  const c = new Client();
  const r = await c.login(account, password);
  if (r.status !== 200) fail(`${account} 登录失败：${r.status} ${r.body.code}`);
  if (!change) return { c, r };
  const next = pw();
  const ch = await c.call('POST', '/me/password', { current_password: password, new_password: next });
  if (ch.status !== 200) fail(`${account} 改密码失败：${ch.status} ${ch.body.code}`);
  return { c, password: next };
}

const expectCode = (r, status, code, what) => {
  if (r.status !== status || r.body.code !== code) fail(`${what}：应回答 ${status} ${code}，实际 ${r.status} ${r.body.code}`);
  if ('password' in r.body) fail(`${what}：回答里不应有密码`);
};

/** 第十二节第 6 条的受控恢复流程（演练版：临时密码经标准输入传入；文档版用 getpass 手工输入，其余步骤相同）。 */
function recover(kind, account, tempPassword) {
  const code = `import sys
from sqlalchemy import delete, select
from vco import security
from vco.app import admin as A
from vco.config import get_settings
from vco.db import session_scope
from vco.models import AdminLoginFailure, AdminUser
kind, account = sys.argv[1], sys.argv[2]
with session_scope() as db:
    a = db.scalars(select(AdminUser).where(AdminUser.account == account)).one()
    if kind == "password":
        pw = sys.stdin.readline().rstrip("\\n")
        A._check_new_password(get_settings(), pw)
        db.execute(delete(AdminLoginFailure).where(AdminLoginFailure.account == account))
        A._revoke_sessions(db, a.id, "password_reset")
        a = db.get(AdminUser, a.id, with_for_update={"key_share": True}, populate_existing=True)
        a.password_hash = security.hash_password(pw)
        a.must_change_password = True
        a.version += 1
        A.audit(db, None, "admin_reset_password", "admin", a.id, a.account)
    else:
        a = db.get(AdminUser, a.id, with_for_update={"key_share": True}, populate_existing=True)
        a.disabled_at = None
        a.version += 1
        A.audit(db, None, "admin_enable", "admin", a.id, a.account)
print("已完成")`;
  return execFileSync(path.join(H.ROOT, 'services/backend/.venv/bin/python'), ['-c', code, kind, account], {
    cwd: path.join(H.ROOT, 'services/backend'),
    input: kind === 'password' ? `${tempPassword}\n` : '',
    encoding: 'utf8',
    env: { ...process.env, VCO_DATABASE_URL: `postgresql+psycopg://vco:vco-dev-only@127.0.0.1:5432/${H.ENV.db}` },
  }).trim();
}

const problem = H.envProblem();
rec.health = (() => {
  try {
    return H.health();
  } catch {
    return null;
  }
})();
try {
  if (problem) fail(`开发服务不可用：${problem}`);
  cleanup(); // 上次中断留下的
  const supPw0 = makeAdmin(SUP, 'db.scalars(select(AdminRole).where(AdminRole.is_super)).one()');
  const permPw0 = makeAdmin(PERM, `AdminRole(id=new_id("rol"), name="${ROLE}", menus=["perm", "audit"], is_super=False)\n    db.add(role)\n    db.flush()`);
  step(`临时建测试超级管理员 ${SUP} 与普通管理员 ${PERM}（角色“${ROLE}”：权限管理、操作记录；首次登录须改密码）`);
  const sup = await signIn(SUP, supPw0);
  const perm = await signIn(PERM, permPw0);
  step('两人登录并改好密码');

  const ids = Object.fromEntries((await sup.c.call('GET', '/admins')).body.items.filter((a) => [SUP, PERM].includes(a.account)).map((a) => [a.account, a]));
  const roles = (await sup.c.call('GET', '/roles')).body.items;
  const superRole = roles.find((r) => r.is_super);
  const myRole = roles.find((r) => r.name === ROLE);
  const auditMax = () => Number(q1('select coalesce(max(id), 0) from admin_audit_log'));

  // ① 普通管理员越权
  const before = auditMax();
  const attempts = [
    ['给自己加超级管理员角色', () => perm.c.call('PUT', `/admins/${ids[PERM].id}/roles`, { role_ids: [myRole.id, superRole.id], version: ids[PERM].version }), 'admin_roles'],
    [`重置 ${SUP} 的密码`, () => perm.c.call('POST', `/admins/${ids[SUP].id}/reset-password`, { version: ids[SUP].version }), 'admin_reset_password'],
    [`停用 ${SUP}`, () => perm.c.call('POST', `/admins/${ids[SUP].id}/disable`, { version: ids[SUP].version }), 'admin_disable'],
    ['编辑自己持有的角色', () => perm.c.call('PUT', `/roles/${myRole.id}`, { name: ROLE, menus: ['perm', 'audit', 'users'], version: myRole.version }), 'role_save'],
  ];
  for (const [what, run, action] of attempts) expectCode(await run(), 403, 'admin.super_only', `${PERM} ${what}`);
  expectCode(await perm.c.call('POST', '/roles', { name: '真实检查-越界', menus: ['perm', 'config'] }), 403, 'admin.out_of_scope', `${PERM} 新建超出自己菜单的角色`);
  const rows = q1(`select action || ':' || result from admin_audit_log where id > ${before} and account = '${PERM}' order by id`).split('\n');
  const want = [...attempts.map(([, , a]) => `${a}:denied_super`), 'role_save:denied_scope'];
  if (JSON.stringify(rows) !== JSON.stringify(want)) fail(`操作记录应为 ${want.join(', ')}，实际 ${rows.join(', ')}`);
  if (q1(`select count(*) from admin_roles where name = '真实检查-越界'`) !== '0') fail('越界角色不应被建出');
  const supAgain = await new Client().login(SUP, sup.password);
  if (supAgain.status !== 200) fail(`${SUP} 应仍能用原密码登录，实际 ${supAgain.status} ${supAgain.body.code}`);
  step(`${PERM} 的 5 种越权都被拒（4 个 super_only、1 个 out_of_scope），回答里没有密码；${SUP} 仍能用原密码登录；操作记录正好多 5 条对应的“被拒绝”`);

  // ② 超级管理员对自己
  const supNow = (await sup.c.call('GET', '/admins')).body.items.find((a) => a.account === SUP);
  expectCode(await sup.c.call('PUT', `/admins/${supNow.id}/roles`, { role_ids: [myRole.id], version: supNow.version }), 409, 'admin.self_super', `${SUP} 去掉自己的超级管理员角色`);
  expectCode(await sup.c.call('POST', `/admins/${supNow.id}/reset-password`, { version: supNow.version }), 409, 'admin.self_reset', `${SUP} 在管理接口重置自己的密码`);
  step(`${SUP} 去掉自己的超级管理员角色 → self_super；在管理接口重置自己的密码 → self_reset`);

  // ③ 恢复演练：忘了密码
  H.sql(`insert into admin_login_failures(account, count, updated_at) values ('${SUP}', 2, now()) on conflict (account) do update set count = 2`);
  const v0 = Number(q1(`select version from admin_users where account = '${SUP}'`));
  const audit0 = auditMax();
  const temp = pw();
  const said = recover('password', SUP, temp);
  if (said.includes(temp)) fail('恢复流程的输出里不应出现临时密码');
  if ((await sup.c.call('GET', '/me')).status !== 401) fail('恢复后旧登录应已作废');
  if ((await new Client().login(SUP, sup.password)).body.code !== 'admin.bad_credentials') fail('恢复后旧密码应失效');
  const viaTemp = await new Client().login(SUP, temp);
  if (viaTemp.status !== 200 || !viaTemp.body.admin?.must_change_password) fail(`临时密码应能登录且必须先改密码，实际 ${viaTemp.status} ${JSON.stringify(viaTemp.body).slice(0, 120)}`);
  if (Number(q1(`select version from admin_users where account = '${SUP}'`)) !== v0 + 1) fail('恢复后版本号应加 1');
  if (q1(`select count(*) from admin_login_failures where account = '${SUP}'`) !== '0') fail('恢复后登录失败计数应清空');
  if (q1(`select count(*) from admin_audit_log where id > ${audit0} and admin_id is null and action = 'admin_reset_password' and target_label = '${SUP}'`) !== '1') fail('应有一条操作者为空的“重置管理员密码”记录');
  if (q1(`select count(*) from admin_audit_log where id > ${audit0} and (coalesce(target_label,'') like '%${temp}%' or coalesce(target_id,'') like '%${temp}%')`) !== '0') fail('操作记录里不应有临时密码');
  step('恢复演练·忘了密码：旧登录作废、旧密码失效、临时密码能登录且必须先改密码、版本号加 1、登录失败计数清空、有一条操作者为空的记录；临时密码没有出现在命令行参数、输出和记录里');

  // ③ 恢复演练：被停用
  H.sql(`update admin_users set disabled_at = now() where account = '${SUP}'`);
  if ((await new Client().login(SUP, temp)).body.code !== 'admin.disabled') fail('模拟停用后应登不进去');
  const audit1 = auditMax();
  recover('enable', SUP);
  const back = await new Client().login(SUP, temp);
  if (back.status !== 200) fail(`启用后应能登录，实际 ${back.status} ${back.body.code}`);
  if (q1(`select count(*) from admin_audit_log where id > ${audit1} and admin_id is null and action = 'admin_enable' and target_label = '${SUP}'`) !== '1') fail('应有一条操作者为空的“启用管理员”记录');
  step('恢复演练·被停用：按同一流程启用后能登录，有一条操作者为空的“启用管理员”记录');
  rec.result = STATUS.PASS;
} catch (e) {
  rec.result = STATUS.FAIL;
  rec.error = String(e?.message ?? e).slice(0, 500);
  console.error(rec.error);
} finally {
  try {
    cleanup();
    rec.cleanup = `已删除 ${SUP}、${PERM}、角色“${ROLE}”及其登录 / 锁定记录；操作记录按只追加保留`;
  } catch (e) {
    rec.cleanup = `清理失败：${String(e?.message ?? e).slice(0, 200)}`;
    rec.result = STATUS.FAIL;
  }
  fs.mkdirSync(path.dirname(path.resolve(OUT)), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log(`${rec.result}，结果已写入 ${OUT}`);
}
