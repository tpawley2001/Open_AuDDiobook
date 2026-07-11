'use client';

import React, { useEffect, useRef, useState, useCallback } from 'react';
import { Monitor } from 'lucide-react';
import { useAudioPlayer } from './AudioPlayerContext';

// Google Cast SDK types — declared inline since @types/chrome.cast isn't installed
declare global {
  interface Window {
    __onGCastApiAvailable?: (loaded: boolean, error?: Error) => void;
    cast?: {
      framework: {
        CastContext: {
          getInstance: () => any;
        };
        RemotePlayerController: new (player: unknown) => any;
        RemotePlayer: new () => any;
      };
    };
  }
}

// Use the default media receiver app ID
const CAST_APP_ID = 'CC1AD845'; // Default Media Receiver

export default function CastButton() {
  const {
    bookId, book, chapterIdx, voice, rate,
    setPlaying,
  } = useAudioPlayer();

  const [castAvailable, setCastAvailable] = useState(false);
  const [casting, setCasting] = useState(false);
  const [castName, setCastName] = useState('');
  const contextRef = useRef<any>(null);
  const lastChapterRef = useRef(-1);
  const lastVoiceRef = useRef('');
  const initDoneRef = useRef(false);

  // Initialize Cast SDK — handles both Chrome's built-in SDK and the script-load path
  useEffect(() => {
    if (initDoneRef.current) return;
    initDoneRef.current = true;

    // Check if Cast SDK is already available (Chrome built-in, or already loaded)
    const checkAvailable = () => {
      if (window.cast?.framework) {
        setCastAvailable(true);
        return true;
      }
      return false;
    };

    // If already available, we're done
    if (checkAvailable()) return;

    // Not available yet — try loading the script
    const script = document.createElement('script');
    script.src = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1';
    script.async = true;
    document.head.appendChild(script);

    // Set up the callback for when the SDK loads
    window.__onGCastApiAvailable = (loaded: boolean) => {
      if (loaded) setCastAvailable(true);
    };

    // Fallback: poll for the SDK in case the callback never fires
    // (Chrome sometimes has the SDK built-in but the script doesn't trigger the callback)
    let attempts = 0;
    const poll = setInterval(() => {
      attempts++;
      if (window.cast?.framework) {
        setCastAvailable(true);
        clearInterval(poll);
      } else if (attempts >= 20) {
        // Give up after ~10 seconds — Cast not available in this browser
        clearInterval(poll);
      }
    }, 500);

    return () => {
      clearInterval(poll);
      // Don't remove the script or clear the callback — doing so can break
      // the Cast SDK initialization in Chrome. The script is harmless to leave.
    };
  }, []);

  // Initialize Cast context once SDK is available
  useEffect(() => {
    if (!castAvailable || !window.cast?.framework) return;

    const context = window.cast.framework.CastContext.getInstance();
    context.setOptions({
      receiverApplicationId: CAST_APP_ID,
      autoJoinPolicy: 'tab_and_origin_scoped',
    });

    contextRef.current = context;

    // Listen for session state changes
    context.addEventListener('sessionstatechange', () => {
      const session = context.getCurrentSession();
      if (session) {
        setCasting(true);
        setCastName(session.getSessionObj()?.receiver?.friendlyName || 'Cast device');
      } else {
        setCasting(false);
        setCastName('');
      }
    });

    // Check if already in a session
    const session = context.getCurrentSession();
    if (session) {
      setCasting(true);
      setCastName(session.getSessionObj()?.receiver?.friendlyName || 'Cast device');
    }
  }, [castAvailable, setPlaying]);

  // When chapter changes while casting, load the new chapter on the receiver
  const loadChapterOnCast = useCallback(async (session: any, cIdx: number) => {
    if (!book || !bookId) return;

    const streamUrl = `${window.location.origin}/api/books/${bookId}/chapter/${cIdx}/stream?voice=${encodeURIComponent(voice)}&speed=${rate}`;
    const title = book.chapters.find((ch) => ch.idx === cIdx)?.title || `Chapter ${cIdx + 1}`;

    const w = window as any;
    const MediaInfoCtor = w['chrome']?.cast?.media?.MediaInfo;
    const LoadRequestCtor = w['chrome']?.cast?.media?.LoadRequest;

    if (!MediaInfoCtor || !LoadRequestCtor) {
      console.error('Cast media classes not available');
      return;
    }

    const info = new MediaInfoCtor(streamUrl, 'audio/mpeg');
    info.metadata = {
      title,
      artist: book.author || 'Unknown',
      album: book.title,
    };
    info.streamType = 'BUFFERED';

    const request = new LoadRequestCtor();
    request.media = info;
    request.autoplay = true;
    request.currentTime = 0;

    session.loadMedia(request, () => {
      lastChapterRef.current = cIdx;
      lastVoiceRef.current = voice;
    }, (e: string) => {
      console.error('Cast loadMedia error:', e);
    });
  }, [book, bookId, voice, rate]);

  // Watch for chapter changes while casting
  useEffect(() => {
    if (!casting || !bookId) return;
    if (chapterIdx === lastChapterRef.current && voice === lastVoiceRef.current) return;

    const context = contextRef.current;
    if (!context) return;
    const session = context.getCurrentSession();
    if (!session) return;

    loadChapterOnCast(session, chapterIdx);
  }, [casting, chapterIdx, voice, bookId, loadChapterOnCast]);

  const handleCastClick = useCallback(async () => {
    const context = contextRef.current;
    if (!context) return;

    if (casting) {
      context.endCurrentSession(true);
      return;
    }

    try {
      const session = await context.requestSession();
      if (bookId != null && book) {
        await loadChapterOnCast(session, chapterIdx);
      }
    } catch (e) {
      console.log('Cast session request cancelled', e);
    }
  }, [casting, bookId, book, chapterIdx, loadChapterOnCast]);

  // Don't hide the button when Cast SDK isn't available — show it
  // disabled with a tooltip so users can see the option exists and
  // know why it isn't working in their browser.
  const buttonDisabled = !castAvailable;

  return (
    <button
      onClick={handleCastClick}
      disabled={buttonDisabled}
      title={
        casting
          ? `Casting to ${castName} — click to disconnect`
          : buttonDisabled
            ? 'Cast to TV (Chrome/Edge on desktop, or Chrome on Android — not supported in this browser)'
            : 'Cast to TV'
      }
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: 36,
        height: 36,
        border: 'none',
        borderRadius: '50%',
        background: casting
          ? 'var(--mc-primary-600, #3b82f6)'
          : buttonDisabled
            ? 'transparent'
            : 'transparent',
        color: casting
          ? '#fff'
          : buttonDisabled
            ? 'var(--mc-text-tertiary, #6b7280)'
            : 'var(--mc-text-secondary, #9ca3af)',
        cursor: buttonDisabled ? 'not-allowed' : 'pointer',
        opacity: buttonDisabled ? 0.4 : 1,
        transition: 'all 0.2s',
        position: 'relative',
        flexShrink: 0,
      }}
    >
      <Monitor size={16} />
      {casting && (
        <span
          style={{
            position: 'absolute',
            top: -2,
            right: -2,
            width: 8,
            height: 8,
            borderRadius: '50%',
            background: '#22c55e',
          }}
        />
      )}
    </button>
  );
}
