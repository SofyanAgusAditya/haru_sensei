export type HaruMascotPose =
  | 'semangat'
  | 'kagum'
  | 'sedih'
  | 'marah'
  | 'bingung'
  | 'tersipu';

export type HaruMascotSize = 'sm' | 'md' | 'lg';

interface HaruMascotProps {
  pose: HaruMascotPose;
  size?: HaruMascotSize;
  className?: string;
  alt?: string;
}

const POSE_ALT: Record<HaruMascotPose, string> = {
  semangat: 'Haru Sensei berpose semangat',
  kagum: 'Haru Sensei berpose kagum',
  sedih: 'Haru Sensei berpose sedih menyemangati',
  marah: 'Haru Sensei berpose tegas menaklukkan kartu bandel',
  bingung: 'Haru Sensei berpose bingung mencari data',
  tersipu: 'Haru Sensei berpose tersipu',
};

const SIZE_CLASSES: Record<HaruMascotSize, string> = {
  sm: 'w-14 h-14',
  md: 'w-24 h-24',
  lg: 'w-28 h-28 sm:w-32 sm:h-32',
};

/**
 * Menampilkan gambar maskot chibi Haru Sensei dalam bingkai membulat seragam.
 */
export function HaruMascot({
  pose,
  size = 'md',
  className = '',
  alt,
}: HaruMascotProps) {
  return (
    <img
      src={`${import.meta.env.BASE_URL}mascot/haru-${pose}.jpg`}
      alt={alt ?? POSE_ALT[pose]}
      width={320}
      height={320}
      decoding="async"
      className={`rounded-2xl object-cover shadow-md ring-2 ring-[#00BFA6]/25 select-none shrink-0 ${SIZE_CLASSES[size]} ${className}`.trim()}
    />
  );
}

/**
 * Memilih pose maskot dan pesan kontekstual berdasarkan persentase skor kuis.
 */
export function getQuizScoreMascot(accuracy: number): {
  pose: HaruMascotPose;
  message: string;
} {
  if (accuracy >= 90) {
    return {
      pose: 'kagum',
      message: 'Sugoi! Haru Sensei kagum dengan hasilmu yang luar biasa!',
    };
  }
  if (accuracy >= 60) {
    return {
      pose: 'semangat',
      message: 'Bagus! Terus pertahankan semangat belajarmu!',
    };
  }
  return {
    pose: 'sedih',
    message:
      'Jangan menyerah ya! Ulangi soal yang salah pelan-pelan, kamu pasti bisa!',
  };
}
