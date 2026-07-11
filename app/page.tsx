'use client';

import { useEffect, useState } from 'react';
import { AudioPlayerProvider } from './components/AudioPlayerContext';
import Audiobooks from './components/Audiobooks';
import MobileAudiobooks from './components/MobileAudiobooks';
import AudioMiniPlayer from './components/AudioMiniPlayer';

// Standalone shell for the AuDDiobooks app. Picks the touch-optimized mobile UI
// below 768px and the desktop UI above it, mirroring how Mission Control's
// shells chose between <MobileAudiobooks/> and <Audiobooks/>. Both are just the
// "books view" — the surrounding chrome (provider + persistent mini-player)
// lives here.
function useIsMobile(): boolean | null {
  const [isMobile, setIsMobile] = useState<boolean | null>(null);
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 768px)');
    const update = () => setIsMobile(mq.matches);
    update();
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, []);
  return isMobile;
}

export default function Page() {
  const isMobile = useIsMobile();

  return (
    <AudioPlayerProvider>
      {/* paddingBottom leaves room for the fixed mini-player */}
      <main
        style={{
          minHeight: '100vh',
          background: 'var(--mc-bg-primary)',
          color: 'var(--mc-text-primary)',
        }}
      >
        {isMobile === null ? null : isMobile ? (
          <MobileAudiobooks />
        ) : (
          <div style={{ maxWidth: 1500, margin: '0 auto', padding: '1.5rem 1.5rem 6rem' }}>
            <Audiobooks />
          </div>
        )}
      </main>
      <AudioMiniPlayer onNavigateToBook={() => { /* single-view app: mini-player already opens the reader */ }} />
    </AudioPlayerProvider>
  );
}
