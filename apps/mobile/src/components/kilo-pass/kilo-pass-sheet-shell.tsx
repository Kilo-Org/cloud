import { useRouter } from 'expo-router';
import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { CenteredState } from '@/components/centered-state';
import { SheetHeader } from '@/components/sheet-header';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { modalSheetSurfaceClass } from '@/lib/form-sheet';
import { cn } from '@/lib/utils';

export function KiloPassModalFrame({
  title,
  children,
}: Readonly<{ title: string; children: ReactNode }>) {
  const router = useRouter();
  const surfaceClass = modalSheetSurfaceClass();
  return (
    <View className={cn('flex-1', surfaceClass)}>
      <SheetHeader
        title={title}
        variant="close"
        topInset="android-window-top"
        surfaceClassName={surfaceClass}
        onDone={() => {
          router.back();
        }}
      />
      {children}
    </View>
  );
}

export function KiloPassErrorState({
  title,
  description,
  retryAccessibilityLabel,
  onRetry,
}: Readonly<{
  title: string;
  description: string;
  retryAccessibilityLabel: string;
  onRetry: () => void;
}>) {
  const { t } = useTranslation();
  return (
    <CenteredState>
      <View className="items-center gap-3 px-4">
        <Text className="text-center font-semibold text-foreground">{title}</Text>
        <Text variant="muted" className="text-center text-sm">
          {description}
        </Text>
        <Button accessibilityLabel={retryAccessibilityLabel} onPress={onRetry} variant="outline">
          <Text>{t('common.retry')}</Text>
        </Button>
      </View>
    </CenteredState>
  );
}
