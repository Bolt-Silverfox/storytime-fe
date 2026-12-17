'use client';

import { useEffect, useState } from 'react';
import ModeSelector from '@/components/mode-selector';
import QuotaIndicator from '@/components/quota-indicator';
import QuotaWall from '@/components/quota-wall';
import StoryReader from '@/components/story-reader';
import Modal from '@/components/ui/modal';
import VoiceSelector, { type SelectedVoice } from '@/components/voice-selector';
import { useStoryQuota } from '@/lib/hooks/use-story-quota';
import { logger } from '@/lib/logger';
import { getReadAlongDefault } from '@/lib/reader/read-along-preference';
import {
  addFavoriteService,
  getAvailableVoicesService,
  getPreferredVoiceService,
  getStoryByIdService,
  getVoiceAccessService,
  isUserLoggedIn,
  listFavoritesService,
  removeFavoriteService,
} from '@/lib/services';

interface StoryDetail {
  id: string;
  title?: string;
  description?: string;
  coverImageUrl?: string;
  isInteractive?: boolean;
  questions?: unknown[];
  [key: string]: unknown;
}

// Display name for the voice that reads when none was explicitly picked (the
// backend's default voice). `key` is a VoiceType key or voice UUID. Display
// only: never used as the TTS voiceId.
const resolveVoiceName = async (key: string | null) => {
  if (!key) {
    return null;
  }
  try {
    const k = key.toLowerCase();
    const v = (await getAvailableVoicesService()).find(
      (x) => x.id.toLowerCase() === k || x.name.toLowerCase() === k
    );
    return v ? v.displayName || v.name : null;
  } catch {
    return null;
  }
};

export default function StoryView({ storyId }: { storyId: string }) {
  const [modalOpen, setModalOpen] = useState(false);
  const [expand, setExpand] = useState(false);
  const [step, setStep] = useState(1);
  // Lives here so the read-along switch survives the reader unmounting.
  const [readAlong, setReadAlong] = useState(getReadAlongDefault);
  const [preparing, setPreparing] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  // Backend refused a NEW story for quota before the reader could mount.
  const [quotaWalled, setQuotaWalled] = useState(false);

  const [isGuest, setIsGuest] = useState(false);
  const [showInteractive, setShowInteractive] = useState(false);
  const [selectedMode, setSelectedMode] = useState<string | null>(null);
  const [selectedVoice, setSelectedVoice] = useState<SelectedVoice | null>(
    null
  );
  const [defaultVoiceName, setDefaultVoiceName] = useState<string | null>(null);
  // Which voice to label when none was picked; resolved off the critical path
  // in an effect so a slow voices list never delays opening the reader.
  const [labelFor, setLabelFor] = useState<{
    guest: boolean;
    key: string | null;
  } | null>(null);
  const [storyDetail, setStoryDetail] = useState<StoryDetail | null>(null);

  // Guests / free users: surface remaining quota. Never block opening a story
  // on quota alone: re-reading an already-read story is always free, and the
  // client can't tell which stories were read. The backend 403s a genuinely new
  // story and the reader shows the wall then.
  const { quota, refetch: refetchQuota } = useStoryQuota();
  const outOfQuota = !!quota && !quota.unlimited && quota.remaining <= 0;

  // Favorites (auth-only). Reflect current saved state and allow toggling.
  const [canFavorite, setCanFavorite] = useState(false);
  const [isFavorite, setIsFavorite] = useState(false);
  const [favoriteBusy, setFavoriteBusy] = useState(false);

  useEffect(() => {
    if (!isUserLoggedIn()) {
      return;
    }
    setCanFavorite(true);
    let active = true;
    listFavoritesService().then((list) => {
      if (active) {
        setIsFavorite(list.some((f) => f.storyId === storyId));
      }
    });
    return () => {
      active = false;
    };
  }, [storyId]);

  useEffect(() => {
    setDefaultVoiceName(null);
    if (!labelFor) {
      return;
    }
    let active = true;
    (async () => {
      const key = labelFor.guest
        ? (await getVoiceAccessService()).defaultVoice
        : labelFor.key;
      const name = await resolveVoiceName(key);
      if (active) {
        setDefaultVoiceName(name);
      }
    })();
    return () => {
      active = false;
    };
  }, [labelFor]);

  const toggleFavorite = async () => {
    setFavoriteBusy(true);
    try {
      if (isFavorite) {
        await removeFavoriteService(storyId);
        setIsFavorite(false);
      } else {
        await addFavoriteService(storyId);
        setIsFavorite(true);
      }
    } catch (err) {
      logger.error('Failed to update favorite', err, {
        expected: 'auto',
      });
    } finally {
      setFavoriteBusy(false);
    }
  };

  const handleStart = async () => {
    setPreparing(true);
    setStartError(null);
    setQuotaWalled(false);
    const guest = !isUserLoggedIn();
    setIsGuest(guest);
    setSelectedMode(null);

    try {
      if (guest) {
        // Guests can browse + preview voices (but not switch), mirroring
        // mobile — so show the voice step first. They read via the guest
        // endpoint (default voice); interactive mode needs questions the guest
        // endpoint omits, so it's hidden.
        setShowInteractive(false);
        setSelectedVoice(null);
        setLabelFor({ guest: true, key: null });
        setStoryDetail(null);
        setStep(1);
        setModalOpen(true);
        return;
      }

      const [detail, preferred, access] = await Promise.all([
        getStoryByIdService(storyId),
        getPreferredVoiceService(),
        getVoiceAccessService(),
      ]);
      setStoryDetail(detail);

      const hasQuestions =
        Array.isArray(detail?.questions) && detail.questions.length > 0;
      const interactive = !!detail?.isInteractive && hasQuestions;
      setShowInteractive(interactive);

      // A preferred voice was explicitly chosen (onboarding or Settings). When
      // there's none, the account may still have a locked/default voice; the
      // backend resolves a null voiceId to DEFAULT_VOICE (NIMBUS), not a free
      // user's locked voice, so the label names the default. Either way the voice
      // is settled and we skip the per-story voice picker (removing the
      // repetitive "pick a voice every time" friction). Only when there's
      // genuinely no voice anywhere do we prompt.
      const hasAccountDefault = !!(access.lockedVoiceId ?? access.defaultVoice);

      if (preferred?.id) {
        setSelectedVoice({
          id: preferred.id,
          name: preferred.name,
        });
        setLabelFor(null);
      } else {
        setSelectedVoice(null);
        setLabelFor({
          guest: false,
          key: access.defaultVoice,
        });
      }

      if (!(preferred?.id || hasAccountDefault)) {
        // Edge case: no preferred voice and no account default. Let the user
        // pick one before reading.
        setStep(1);
      } else if (interactive) {
        // Voice is settled; the only remaining choice is plain vs interactive.
        setStep(2);
      } else {
        // Non-interactive story with a known voice: go straight to listening.
        setSelectedMode('plain');
        setStep(3);
      }
      setModalOpen(true);
    } catch (err) {
      // getStoryByIdService rethrows { status, data } (data = response body).
      const { status, data } = (err ?? {}) as {
        status?: number | null;
        data?: { code?: string };
      };
      if (status === 403 || data?.code === 'STORY_LIMIT_EXCEEDED') {
        setQuotaWalled(true);
        // The cached count may be stale (another session used the quota up):
        // refresh so the indicator agrees with the wall.
        void refetchQuota();
        return;
      }
      logger.error('Failed to prepare story', err, {
        expected: 'auto',
      });
      setStartError('We couldn’t open this story. Please try again.');
    } finally {
      setPreparing(false);
    }
  };

  const voiceName = selectedVoice?.name ?? defaultVoiceName ?? 'Default voice';
  const voiceId = isGuest ? null : (selectedVoice?.id ?? null);

  const modalTitle =
    step === 1
      ? 'Select preferred AI voice'
      : step === 2
        ? 'Choose story mode'
        : 'Read story';

  return (
    <div className='flex flex-col items-center gap-3'>
      <button
        type='button'
        onClick={handleStart}
        disabled={preparing}
        className='rounded-2xl bg-brand px-8 py-4 text-base font-semibold text-white transition hover:opacity-90 disabled:opacity-60'
      >
        {preparing ? 'Opening…' : 'Read this story'}
      </button>
      {outOfQuota ? (
        <QuotaIndicator variant='banner' className='w-full max-w-md' />
      ) : (
        <QuotaIndicator variant='compact' />
      )}
      {canFavorite && (
        <button
          type='button'
          onClick={toggleFavorite}
          disabled={favoriteBusy}
          className='flex items-center gap-2 rounded-2xl border border-line-mid px-5 py-2.5 text-sm font-semibold text-body transition hover:bg-cream disabled:opacity-60'
        >
          <span>{isFavorite ? '❤️' : '🤍'}</span>
          {isFavorite ? 'Saved to favorites' : 'Save to favorites'}
        </button>
      )}
      {quotaWalled && <QuotaWall isGuest={false} />}
      {startError && (
        <p className='text-sm text-red-600 dark:text-red-400'>{startError}</p>
      )}

      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title={modalTitle}
        expandable={true}
        setExpand={setExpand}
        expand={expand}
      >
        {step === 1 && (
          <VoiceSelector
            setStep={setStep}
            expand={expand}
            isGuest={isGuest}
            onVoiceSelected={(voice) => setSelectedVoice(voice)}
          />
        )}
        {step === 2 && (
          <ModeSelector
            setStep={setStep}
            expand={expand}
            onModeSelect={(mode) => setSelectedMode(mode)}
            showInteractive={showInteractive}
          />
        )}
        {step === 3 && (
          <StoryReader
            key={storyId}
            img={storyDetail?.coverImageUrl ?? ''}
            title={storyDetail?.title ?? ''}
            description={storyDetail?.description ?? ''}
            voice={voiceName}
            voiceId={voiceId}
            isGuest={isGuest}
            setStep={setStep}
            mode={selectedMode}
            storyId={storyId}
            readAlong={readAlong}
            onReadAlongChange={setReadAlong}
          />
        )}
      </Modal>
    </div>
  );
}
