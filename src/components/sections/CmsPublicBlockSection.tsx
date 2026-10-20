import React from 'react';
import { CmsPublicBlockSectionConfig } from '../../domain/content';

export function CmsPublicBlockSection({ config }: { config: CmsPublicBlockSectionConfig }) {
  if (!config.supported) return null;
  return (
    <section className="border-b border-[#D6CFC2] bg-[#FAF8F5] px-4 py-12 sm:px-8">
      <div className="mx-auto max-w-6xl">
        {config.eyebrow && <p className="text-xs font-semibold tracking-[0.2em] text-[#7A1C1D] uppercase">{config.eyebrow}</p>}
        {config.headline && <h2 className="mt-2 font-editorial text-3xl font-semibold text-[#161311]">{config.headline}</h2>}
        {config.body && <p className="mt-3 max-w-3xl text-sm leading-relaxed text-[#524B44]">{config.body}</p>}
        {config.items.length > 0 && <ul className="mt-6 grid gap-4 sm:grid-cols-3">{config.items.map((item, index) => <li key={`${config.id}-${index}`} className="border border-[#D6CFC2] bg-white p-4"><strong>{item.title}</strong>{item.description && <p className="mt-1 text-sm text-[#524B44]">{item.description}</p>}{item.value && <p className="mt-2 font-mono text-sm">{item.value}</p>}</li>)}</ul>}
        {config.cta && <a href={config.cta.href} className="mt-6 inline-block bg-[#161311] px-5 py-3 text-xs font-semibold text-white uppercase">{config.cta.label}</a>}
      </div>
    </section>
  );
}
