import { useI18n } from '@vco/ui';
import { PublicShell } from '../layout';
import { PageHero } from '../site/parts';

const SECTIONS = ['install', 'start', 'prerun', 'cost', 'privacy'] as const;

/** 使用说明：改版（PLAN-008-v1）只换外观——换成公共外框与星空标题区，正文不变。 */
export default function Help() {
  const { t } = useI18n();
  return (
    <PublicShell title={t('help.title')} legacy>
      <PageHero title={t('help.title')} sub={t('help.subtitle')} />
      <div className="site-wrap legacy-body">
        <div className="stack">
          {SECTIONS.map((s) => (
            <section key={s} className="panel">
              <h2>{t(`help.${s}.title`)}</h2>
              <p style={{ marginTop: 12 }}>{t(`help.${s}.body`)}</p>
            </section>
          ))}
        </div>
      </div>
    </PublicShell>
  );
}
