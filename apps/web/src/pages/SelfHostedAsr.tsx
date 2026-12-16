import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { Schemas } from '@vco/contracts';
import { useI18n } from '@vco/ui';
import { api } from '../app';
import { PublicShell } from '../layout';
import EXAMPLES from '../site/self-hosted-asr-examples.json';

type Spec = Schemas['SelfHostedAsrSpec'];

/** 自建语音识别服务的格式（ISS-126，原型 PROTO-001-v23 S2）：不需要登录（Plan Q1）。
 *  数字由后端 GET /asr/self-hosted-spec 给出（就是识别调用实际用的值），读不出来时显示“—”并提示刷新；
 *  例子在 site/self-hosted-asr-examples.json，后端测试用同一份检查它们能通过真正的检查程序。 */
export default function SelfHostedAsr() {
  const { t } = useI18n();
  const [spec, setSpec] = useState<Spec | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    api.get('/asr/self-hosted-spec').then(setSpec, () => setFailed(true));
  }, []);
  const n = (k: Exclude<keyof Spec, 'ports'>) => (spec ? String(spec[k]) : '—');
  const ports = spec ? spec.ports.join(' / ') : '—';
  const title = t('asrdoc.title');

  const fields: [string, 'array' | 'number' | 'string', boolean, string][] = [
    ['segments', 'array', true, t('asrdoc.f.segments')],
    ['segments[].start', 'number', true, t('asrdoc.f.start')],
    ['segments[].end', 'number', true, t('asrdoc.f.end')],
    ['segments[].text', 'string', true, t('asrdoc.f.text')],
    ['language', 'string', false, t('asrdoc.f.language', { n: n('language_max') })],
    ['segments[].no_speech_prob', 'number', false, t('asrdoc.f.nsp')],
    ['segments[].avg_logprob', 'number', false, t('asrdoc.f.alp')],
  ];
  // 出错表（2026-10-22 用户决定：状态码 / 标准定义 / 可能的原因 / VCO 怎么处理；不是状态码的情况列在表下）
  const errors: [string, string][] = [
    ['401', '401'],
    ['403', '403'],
    ['402', '402'],
    ['404', '404'],
    ['429', '429'],
    ['502 / 503 / 529', '503'],
    ['530', '530'],
    [t('asrdoc.e.5xx.code'), '5xx'],
    ['3xx', '3xx'],
  ];
  const code = (s: string, label: string) => (
    <pre className="code-block" tabIndex={0} aria-label={label} translate="no">
      <code>{s}</code>
    </pre>
  );
  const sections: [string, string, ReactNode][] = [
    [
      's1',
      t('asrdoc.s1'),
      <>
        <p>{t('asrdoc.s1.p1')}</p>
        <p>{t('asrdoc.s1.p2', { ports })}</p>
        <p>{t('asrdoc.s1.p3')}</p>
      </>,
    ],
    [
      's2',
      t('asrdoc.s2'),
      <>
        <p>{t('asrdoc.s2.p1')}</p>
        <ul className="doc-list">
          <li>{t('asrdoc.s2.li1')}</li>
          <li>{t('asrdoc.s2.li2')}</li>
          <li>{t('asrdoc.s2.li3', { rate: n('sample_rate') })}</li>
          <li>{t('asrdoc.s2.li4')}</li>
        </ul>
        <p>{t('asrdoc.s2.p2', { n: n('in_flight') })}</p>
      </>,
    ],
    [
      's3',
      t('asrdoc.s3'),
      <>
        <p>{t('asrdoc.s3.p1')}</p>
        <div className="table-scroll">
          <table className="doc-table">
            <thead>
              <tr>
                <th>{t('asrdoc.col.field')}</th>
                <th>{t('asrdoc.col.type')}</th>
                <th>{t('asrdoc.col.need')}</th>
                <th>{t('asrdoc.col.desc')}</th>
              </tr>
            </thead>
            <tbody>
              {fields.map(([f, ty, req, d]) => (
                <tr key={f}>
                  <td data-label={t('asrdoc.col.field')}>
                    <code translate="no">{f}</code>
                  </td>
                  <td data-label={t('asrdoc.col.type')}>{t(`asrdoc.t.${ty}`)}</td>
                  <td data-label={t('asrdoc.col.need')}>{t(req ? 'asrdoc.yes' : 'asrdoc.no')}</td>
                  <td data-label={t('asrdoc.col.desc')}>{d}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p>{t('asrdoc.s3.p2')}</p>
        <ul className="doc-list">
          <li>{t('asrdoc.r1', { slack: n('time_slack_s') })}</li>
          <li>{t('asrdoc.r2')}</li>
          <li>{t('asrdoc.r3', { nsp: n('no_speech_prob'), alp: n('avg_logprob') })}</li>
        </ul>
      </>,
    ],
    [
      's4',
      t('asrdoc.s4'),
      <>
        <p>{t('asrdoc.s4.req')}</p>
        {code(EXAMPLES.request, 'curl')}
        <p>{t('asrdoc.s4.res')}</p>
        {code(EXAMPLES.responses[0], 'JSON')}
        <p>{t('asrdoc.s4.res2')}</p>
        {code(EXAMPLES.responses[1], 'JSON')}
      </>,
    ],
    [
      's5',
      t('asrdoc.s5'),
      <>
        <p>{t('asrdoc.e.p1')}</p>
        <div className="table-scroll">
          <table className="doc-table">
            <thead>
              <tr>
                <th>{t('asrdoc.col.code')}</th>
                <th>{t('asrdoc.col.def')}</th>
                <th>{t('asrdoc.col.cause')}</th>
                <th>{t('asrdoc.col.vco')}</th>
              </tr>
            </thead>
            <tbody>
              {errors.map(([label, k]) => (
                <tr key={k}>
                  <td className={k === '5xx' ? undefined : 'nowrap'} data-label={t('asrdoc.col.code')}>
                    {label}
                  </td>
                  <td data-label={t('asrdoc.col.def')}>{t(`asrdoc.e.${k}.def`)}</td>
                  <td data-label={t('asrdoc.col.cause')}>{t(`asrdoc.e.${k}.cause`)}</td>
                  <td data-label={t('asrdoc.col.vco')}>{t(`asrdoc.e.${k}.vco`, { n: n('max_attempts') })}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p>{t('asrdoc.e.p2')}</p>
        <ul className="doc-list">
          <li>{t('asrdoc.e.timeout', { s: n('timeout_s') })}</li>
          <li>{t('asrdoc.e.refused', { n: n('max_attempts') })}</li>
          <li>{t('asrdoc.e.bad200')}</li>
          <li>{t('asrdoc.e.other')}</li>
        </ul>
      </>,
    ],
    ['s6', t('asrdoc.s6'), <p>{t('asrdoc.s6.p1', { sec: n('probe_s'), test: n('test_timeout_s'), s: n('timeout_s') })}</p>],
    ['s7', t('asrdoc.s7'), <p>{t('asrdoc.s7.p1')}</p>],
  ];

  return (
    <PublicShell title={title}>
      <section className="page-hero site-wrap">
        <div className="card-dark dark">
          <h1>{title}</h1>
          <p>{t('asrdoc.sub')}</p>
          <span className="bg-credit">NASA</span>
        </div>
      </section>
      <section className="site-wrap section tight">
        {failed && (
          <div className="notice warn" role="alert" id="spec-down">
            {t('asrdoc.specDown')}
          </div>
        )}
        <div className="legal-page">
          <nav className="legal-toc" aria-labelledby="asrdoc-toc-t">
            <h2 id="asrdoc-toc-t">{t('legal.toc')}</h2>
            {sections.map(([id, h], i) => (
              <a key={id} href={`#${id}`}>
                {i + 1}. {h}
              </a>
            ))}
          </nav>
          <div className="legal-body doc-body">
            {sections.map(([id, h, body], i) => (
              <section key={id} id={id} aria-labelledby={`${id}-t`}>
                <h2 id={`${id}-t`}>
                  {i + 1}. {h}
                </h2>
                {body}
              </section>
            ))}
            <p className="legal-see">
              <Link className="link" to="/settings/asr">
                {t('asrdoc.back')}
              </Link>
            </p>
          </div>
        </div>
      </section>
    </PublicShell>
  );
}
