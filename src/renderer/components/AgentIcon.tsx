import React from 'react';
import { Bot, Network } from 'lucide-react';

const iconFiles = import.meta.glob<string>('../assets/agents/*.webp', {
  eager: true,
  import: 'default',
  query: '?url&no-inline',
});

const tile = 'inline-flex size-7 shrink-0 items-center justify-center rounded-lg bg-slate-800/80';

export function AgentIcon({ agentId }: { agentId: string }) {
  const icon = iconFiles[`../assets/agents/${agentId}.webp`];
  const darkIcon = iconFiles[`../assets/agents/${agentId}.dark.webp`];

  if (!icon) {
    const Glyph = agentId === 'universal-agents' ? Network : Bot;
    return <span aria-hidden="true" className={tile}><Glyph className="size-4 text-slate-400" /></span>;
  }

  return (
    <picture aria-hidden="true" className={tile}>
      {darkIcon && <source media="(prefers-color-scheme: dark)" srcSet={darkIcon} />}
      <img src={icon} alt="" loading="lazy" decoding="async" className="size-5 object-contain" />
    </picture>
  );
}
