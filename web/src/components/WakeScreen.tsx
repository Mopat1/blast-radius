import { Mark } from './icons';

export function WakeScreen({ slow, failed, onRetry }: { slow: boolean; failed: boolean; onRetry: () => void }) {
  if (!slow) return <div className="wake" aria-busy="true" />;
  return (
    <div className="wake" role="status" aria-live="polite">
      <div>
        <Mark size={40} />
        {failed ? (
          <>
            <h1 style={{ fontSize: 20, fontWeight: 600 }}>The server isn't responding</h1>
            <p>It may be restarting after an update. Wait a minute, then try again.</p>
            <button className="btn btn-primary" onClick={onRetry}>
              Try again
            </button>
          </>
        ) : (
          <>
            <div className="status-line">
              <span className="spinner" /> Starting the server
            </div>
            <p>BlastRadius runs on free hosting that sleeps when nobody is using it. The first visit can take up to a minute.</p>
          </>
        )}
      </div>
    </div>
  );
}
