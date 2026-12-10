import { ImagePlaceholder } from '@/components/ImagePlaceholder';

const DoubanCardSkeleton = () => {
  return (
    <div className='w-full'>
      <div className='group relative w-full rounded-lg bg-transparent shadow-none flex flex-col'>
        {/* 图片占位符 - 骨架屏效果 */}
        <ImagePlaceholder aspectRatio='aspect-[2/3]' />

        {/* 信息层骨架 */}
        <div className='flex flex-col items-center justify-center'>
          <div className='mt-2 h-4 w-3/4 rounded bg-white/[0.08] animate-pulse' />
        </div>
      </div>
    </div>
  );
};

export default DoubanCardSkeleton;
