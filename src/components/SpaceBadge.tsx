import { lazy, Suspense } from 'react';
import { Layers } from 'lucide-react';
import type { Space } from '@/types';
import { useAppStore } from '@/stores/appStore';

const DynamicLucideIcon = lazy(() => import('./LucideIconPicker').then(m => ({ default: m.DynamicLucideIcon })));

export function SpaceIcon({ space, size = 16 }: { space: Pick<Space, 'icon' | 'color'>; size?: number }) {
  return (
    <Suspense fallback={<Layers size={size} color={space.color} className="shrink-0" aria-hidden />}>
      <DynamicLucideIcon name={space.icon} size={size} color={space.color} fallback={Layers} className="shrink-0" />
    </Suspense>
  );
}

export function SpaceBadge({ id, className = '' }: { id: number; className?: string }) {
  const space = useAppStore(s => s.spaces.find(item => item.id === id));
  if (!space) return null;
  return (
    <span title={space.name} className={`inline-flex max-w-[100px] shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ${className}`}
      style={{ color: space.color, backgroundColor: `${space.color}18` }}>
      <SpaceIcon space={space} size={11} />
      <span className="truncate">{space.name}</span>
    </span>
  );
}
