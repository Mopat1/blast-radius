import { useEffect, useRef, type ReactNode } from 'react';

/* Native <dialog>: focus trapping, Esc to close and inert background for free. */
export function Dialog({ children, onClose, labelledBy, className }: {
  children: ReactNode; onClose: () => void; labelledBy: string; className?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current!;
    if (!d.open) d.showModal();
    const onCancel = (e: Event) => { e.preventDefault(); onClose(); };
    d.addEventListener('cancel', onCancel);
    return () => d.removeEventListener('cancel', onCancel);
  }, [onClose]);
  return (
    <dialog ref={ref} aria-labelledby={labelledBy} className={className}
      onMouseDown={(e) => { if (e.target === ref.current) onClose(); }}>
      {children}
    </dialog>
  );
}
