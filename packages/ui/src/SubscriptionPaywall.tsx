import type {
  BillingPeriod,
  ExtraCampAddOnInfo,
  KindlingPackSize,
  SubscriptionTier,
  TierInfo,
} from '@bondfires/app'
import { useState } from 'react'
import { Linking, Platform, Pressable, ScrollView } from 'react-native'
import { Card, Sheet, Text, XStack, YStack } from 'tamagui'
import { Button } from './Button'
import { Check, Crown, Flame, Sparkles, Star, X } from './icons'
import { Spinner } from './Spinner'

const TIER_ICONS: Record<string, typeof Flame> = {
  plus: Flame,
  premium: Crown,
  pro: Sparkles,
}

interface SubscriptionPaywallProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  tiers: TierInfo[]
  extraCampAddOn?: ExtraCampAddOnInfo | null
  currentTier: SubscriptionTier
  onPurchase: (tier: SubscriptionTier, productId?: string) => void
  onPurchaseExtraCamp?: (productId?: string) => void
  onRestore: () => void
  isPurchasing: boolean
  isRestoring: boolean
  purchasingTier: SubscriptionTier | null
  purchasingProductId?: string | null
  lastError: string | null
  productFetchFailed?: boolean
  onRetryProductFetch?: () => void
  isRetryingProductFetch?: boolean
}

export function SubscriptionPaywall({
  open,
  onOpenChange,
  tiers,
  extraCampAddOn,
  currentTier,
  onPurchase,
  onPurchaseExtraCamp,
  onRestore,
  isPurchasing,
  isRestoring,
  purchasingTier,
  purchasingProductId,
  lastError,
  productFetchFailed,
  onRetryProductFetch,
  isRetryingProductFetch = false,
}: SubscriptionPaywallProps) {
  const [selectedPeriods, setSelectedPeriods] = useState<
    Partial<Record<SubscriptionTier, BillingPeriod>>
  >({})
  const [selectedKindlingPackSize, setSelectedKindlingPackSize] =
    useState<KindlingPackSize>('threePack')

  if (!open) return null

  const freeTier = tiers.find((tier) => tier.tier === 'free')

  const handlePurchase = (tier: SubscriptionTier, productId?: string) => {
    if (tier === 'free' || tier === currentTier) {
      onOpenChange(false)
      return
    }
    onPurchase(tier, productId)
  }

  const handlePeriodChange = (tier: SubscriptionTier, period: BillingPeriod) => {
    setSelectedPeriods((current) => ({ ...current, [tier]: period }))
  }

  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      snapPoints={[90]}
      dismissOnSnapToBottom
      disableDrag={false}
    >
      <Sheet.Overlay
        backgroundColor="rgba(0,0,0,0.6)"
        transition="quick"
        opacity={{ default: 1, enter: 0, exit: 0 }}
      />
      <Sheet.Container
        padding={20}
        borderTopLeftRadius={24}
        borderTopRightRadius={24}
        overflow="hidden"
      >
        <Sheet.Background
          backgroundColor={'backgroundHover'}
          borderTopLeftRadius={24}
          borderTopRightRadius={24}
        />
        {/* Header */}
        <XStack justifyContent="space-between" alignItems="center" marginBottom={20}>
          <YStack>
            <Text color={'color'} fontSize={22} fontWeight="700">
              Choose a Plan
            </Text>
            <Text color={'placeholderColor'} fontSize={14} marginTop={4}>
              Create bondfires with Plus or higher
            </Text>
          </YStack>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close subscription plans"
            onPress={() => onOpenChange(false)}
          >
            <YStack
              width={36}
              height={36}
              borderRadius={18}
              backgroundColor={'borderColor'}
              alignItems="center"
              justifyContent="center"
            >
              <X size={20} color={'color'} />
            </YStack>
          </Pressable>
        </XStack>

        {/* Product fetch failure — offer retry */}
        {productFetchFailed && onRetryProductFetch ? (
          <Card
            backgroundColor={'backgroundPress'}
            borderColor={'error'}
            borderWidth={1}
            padding={12}
            borderRadius={12}
            marginBottom={16}
          >
            <XStack alignItems="center" justifyContent="space-between">
              <YStack flex={1} paddingRight={12}>
                <Text color={'error'} fontSize={13} fontWeight="600">
                  Couldn't load pricing
                </Text>
                <Text color={'placeholderColor'} fontSize={12} marginTop={2}>
                  Check your connection and try again.
                </Text>
              </YStack>
              <Button
                variant="outline"
                size="sm"
                borderColor={'error'}
                onPress={onRetryProductFetch}
                disabled={isRetryingProductFetch}
              >
                {isRetryingProductFetch ? <Spinner size="small" color={'error'} /> : null}
                <Text color={'error'} fontSize={13} fontWeight="600">
                  {isRetryingProductFetch ? 'Retrying…' : 'Retry'}
                </Text>
              </Button>
            </XStack>
          </Card>
        ) : null}

        {/* Error message */}
        {lastError && (
          <Card backgroundColor={'error'} padding={12} borderRadius={12} marginBottom={16}>
            <Text color={'color'} fontSize={13}>
              {lastError}
            </Text>
          </Card>
        )}

        {/* Tier cards */}
        <ScrollView
          showsVerticalScrollIndicator={false}
          style={{ flex: 1 }}
          contentContainerStyle={{ paddingBottom: 20 }}
        >
          <YStack gap={12}>
            {/* Free tier — sourced from the `tiers` prop so the feature list
                stays consistent with the in-flow messaging (empty state,
                explainer, hearth card). See GlobalPaywall's freeTier. */}
            {freeTier ? (
              <TierCard
                tier="free"
                displayName={freeTier.displayName}
                price={freeTier.price ?? '$0'}
                description={freeTier.description}
                features={freeTier.features}
                isCurrent={freeTier.isCurrent}
                onPurchase={handlePurchase}
                isPurchasing={isPurchasing && purchasingTier === 'free'}
              />
            ) : null}

            <Text fontSize={14} color="color">
              Subscriptions renew automatically at the price shown for each month or year until
              canceled.
              {Platform.OS === 'ios'
                ? ' Manage or cancel in Settings → Apple Account → Subscriptions at least 24 hours before renewal.'
                : ' Manage or cancel in Google Play → Payments & subscriptions → Subscriptions before renewal.'}
            </Text>
            {/* Paid tiers */}
            {tiers
              .filter((t) => t.tier !== 'free')
              .map((tier) => (
                <TierCard
                  key={tier.tier}
                  tier={tier.tier}
                  displayName={tier.displayName}
                  price={tier.price}
                  annualPrice={tier.annualPrice ?? null}
                  productId={tier.productId}
                  annualProductId={tier.annualProductId ?? null}
                  description={tier.description}
                  features={tier.features}
                  isCurrent={tier.isCurrent}
                  isFeatured={tier.isFeatured}
                  isAvailable={tier.isAvailable}
                  selectedPeriod={selectedPeriods[tier.tier] ?? 'monthly'}
                  onPeriodChange={handlePeriodChange}
                  onPurchase={handlePurchase}
                  isPurchasing={isPurchasing && purchasingTier === tier.tier}
                />
              ))}

            {extraCampAddOn && onPurchaseExtraCamp ? (
              <AddOnCard
                addOn={extraCampAddOn}
                selectedSize={selectedKindlingPackSize}
                onSizeChange={setSelectedKindlingPackSize}
                onPurchase={onPurchaseExtraCamp}
                isPurchasing={
                  isPurchasing &&
                  !!purchasingProductId &&
                  (purchasingProductId === extraCampAddOn.threePackProductId ||
                    purchasingProductId === extraCampAddOn.tenPackProductId)
                }
              />
            ) : null}
          </YStack>
        </ScrollView>

        <XStack justifyContent="center" alignItems="center" flexWrap="wrap" columnGap={18}>
          <Pressable
            accessibilityRole="link"
            onPress={() => Linking.openURL('https://bondfires.org/terms')}
            style={{ paddingVertical: 12 }}
          >
            <Text color="color" fontSize={13} textDecorationLine="underline">
              Terms of Use
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="link"
            onPress={() => Linking.openURL('https://bondfires.org/privacy')}
            style={{ paddingVertical: 12 }}
          >
            <Text color="color" fontSize={13} textDecorationLine="underline">
              Privacy Policy
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            style={{ paddingVertical: 12 }}
            accessibilityLabel="Restore subscription purchases"
            onPress={onRestore}
            disabled={isRestoring}
          >
            <XStack alignItems="center" gap={6}>
              {isRestoring ? <Spinner size="small" color={'placeholderColor'} /> : null}
              <Text color={'placeholderColor'} fontSize={13} textDecorationLine="underline">
                {isRestoring ? 'Restoring...' : 'Restore purchases'}
              </Text>
            </XStack>
          </Pressable>
        </XStack>
      </Sheet.Container>
    </Sheet>
  )
}

interface TierCardProps {
  tier: SubscriptionTier
  displayName: string
  price: string | null
  annualPrice?: string | null
  productId?: string | null
  annualProductId?: string | null
  description: string
  features: { label: string; included: boolean }[]
  isCurrent: boolean
  isAvailable?: boolean
  isFeatured?: boolean
  selectedPeriod?: BillingPeriod
  onPeriodChange?: (tier: SubscriptionTier, period: BillingPeriod) => void
  onPurchase: (tier: SubscriptionTier, productId?: string) => void
  isPurchasing: boolean
}

function TierCard({
  tier,
  displayName,
  price,
  annualPrice,
  productId,
  annualProductId,
  description,
  features,
  isCurrent,
  isAvailable = true,
  isFeatured,
  selectedPeriod = 'monthly',
  onPeriodChange,
  onPurchase,
  isPurchasing,
}: TierCardProps) {
  const TierIcon = tier === 'free' ? Star : (TIER_ICONS[tier] ?? Star)
  const isFree = tier === 'free'
  const monthlyAvailable = !!productId && !!price
  const annualAvailable = !!annualProductId && !!annualPrice
  const activePeriod =
    selectedPeriod === 'annual' && annualAvailable
      ? 'annual'
      : monthlyAvailable
        ? 'monthly'
        : annualAvailable
          ? 'annual'
          : 'monthly'
  const selectedProductId = activePeriod === 'annual' ? annualProductId : productId
  const selectedPrice = activePeriod === 'annual' ? annualPrice : price
  const isComingSoon = !isFree && (!isAvailable || !selectedProductId || !selectedPrice)
  const accentColor = isFeatured ? 'secondary' : isCurrent ? 'primary' : 'borderColor'
  const priceColor = isComingSoon ? 'placeholderColor' : 'secondary'
  const ctaColor = isFeatured ? 'color' : 'primary'
  const ctaLabel = isFree ? 'Continue free' : `Choose ${displayName}`

  return (
    <Card
      backgroundColor={'backgroundPress'}
      borderWidth={isFeatured ? 2 : isCurrent ? 2 : 1}
      borderColor={accentColor}
      borderRadius={12}
      padding={16}
      opacity={isComingSoon ? 0.72 : 1}
    >
      {/* Tier header */}
      <XStack justifyContent="space-between" alignItems="center" marginBottom={12}>
        <XStack alignItems="center" gap={8}>
          <TierIcon size={20} color={'primary'} />
          <YStack gap={2}>
            <XStack alignItems="center" gap={8}>
              <Text color={'color'} fontSize={18} fontWeight="700">
                {displayName}
              </Text>
              {isFeatured ? <PlanBadge label="Recommended" /> : null}
            </XStack>
            {isCurrent ? (
              <Text color={'primary'} fontSize={11}>
                Current
              </Text>
            ) : null}
          </YStack>
        </XStack>
        <YStack alignItems="flex-end">
          <Text color={priceColor} fontSize={18} fontWeight="700">
            {selectedPrice ?? 'Coming Soon'}
          </Text>
          {!isFree && !isComingSoon && (
            <Text color={'placeholderColor'} fontSize={11}>
              /{activePeriod === 'annual' ? 'year' : 'month'}
            </Text>
          )}
        </YStack>
      </XStack>

      {/* Description */}
      <Text color={'placeholderColor'} fontSize={13} marginBottom={12}>
        {description}
      </Text>

      {!isFree && annualProductId ? (
        <XStack gap={8} marginBottom={12}>
          <BillingOption
            label="Monthly"
            price={price}
            selected={activePeriod === 'monthly'}
            disabled={!productId || !price}
            onPress={() => onPeriodChange?.(tier, 'monthly')}
          />
          <BillingOption
            label="Annual"
            price={annualPrice ?? 'Coming Soon'}
            selected={activePeriod === 'annual'}
            disabled={!annualProductId || !annualPrice}
            onPress={() => onPeriodChange?.(tier, 'annual')}
          />
        </XStack>
      ) : null}

      {/* Features */}
      <YStack gap={8} marginBottom={16}>
        {features.map((feature) => (
          <XStack key={feature.label} alignItems="center" gap={8}>
            {feature.included ? (
              <Check size={14} color={'success'} />
            ) : (
              <X size={14} color={'placeholderColor'} opacity={0.45} />
            )}
            <Text
              color={feature.included ? 'color' : 'placeholderColor'}
              fontSize={13}
              opacity={feature.included ? 1 : 0.55}
            >
              {feature.label}
            </Text>
          </XStack>
        ))}
      </YStack>

      {/* Action button */}
      {isCurrent ? (
        <Button
          variant="outline"
          size="md"
          disabled
          opacity={0.7}
          borderColor={'primary'}
          color={'primary'}
        >
          <Text color={'primary'} fontWeight="600">
            Current plan
          </Text>
        </Button>
      ) : (
        <Button
          variant={isFeatured ? 'primary' : 'outline'}
          size="md"
          disabled={isPurchasing || isComingSoon}
          onPress={() => onPurchase(tier, selectedProductId ?? undefined)}
          borderColor={
            isFeatured ? 'transparent' : isAvailable ? 'placeholderColor' : 'borderColor'
          }
          opacity={isPurchasing || isComingSoon ? 0.65 : 1}
        >
          <XStack alignItems="center" gap={8}>
            {isPurchasing ? (
              <Spinner size="small" color={isFeatured ? 'color' : 'primary'} />
            ) : null}
            <Text color={isComingSoon ? 'placeholderColor' : ctaColor} fontWeight="600">
              {isFree
                ? ctaLabel
                : isComingSoon
                  ? 'Coming soon'
                  : isPurchasing
                    ? 'Processing...'
                    : ctaLabel}
            </Text>
          </XStack>
        </Button>
      )}
    </Card>
  )
}

interface AddOnCardProps {
  addOn: ExtraCampAddOnInfo
  selectedSize: KindlingPackSize
  onSizeChange: (size: KindlingPackSize) => void
  onPurchase: (productId?: string) => void
  isPurchasing: boolean
}

function AddOnCard({
  addOn,
  selectedSize,
  onSizeChange,
  onPurchase,
  isPurchasing,
}: AddOnCardProps) {
  const threePackAvailable = !!addOn.threePackProductId && !!addOn.threePackPrice
  const tenPackAvailable = !!addOn.tenPackProductId && !!addOn.tenPackPrice
  const activeSize =
    selectedSize === 'tenPack' && tenPackAvailable
      ? 'tenPack'
      : threePackAvailable
        ? 'threePack'
        : tenPackAvailable
          ? 'tenPack'
          : 'threePack'
  const selectedProductId =
    activeSize === 'tenPack' ? addOn.tenPackProductId : addOn.threePackProductId
  const selectedPrice = activeSize === 'tenPack' ? addOn.tenPackPrice : addOn.threePackPrice
  const isComingSoon = !addOn.isAvailable || !selectedProductId || !selectedPrice

  return (
    <Card
      backgroundColor={'backgroundPress'}
      borderWidth={1}
      borderColor={'borderColor'}
      borderRadius={12}
      padding={16}
      opacity={isComingSoon ? 0.72 : 1}
    >
      <XStack justifyContent="space-between" alignItems="center" marginBottom={12}>
        <XStack alignItems="center" gap={8}>
          <Sparkles size={20} color={'secondary'} />
          <YStack gap={2}>
            <XStack alignItems="center" gap={8}>
              <Text color={'color'} fontSize={18} fontWeight="700">
                {addOn.displayName}
              </Text>
              <PlanBadge label="Pro add-on" />
            </XStack>
            <Text color={'placeholderColor'} fontSize={11}>
              Permanent public camp kindling packs
            </Text>
          </YStack>
        </XStack>
        <YStack alignItems="flex-end">
          <Text
            color={isComingSoon ? 'placeholderColor' : 'secondary'}
            fontSize={18}
            fontWeight="700"
          >
            {selectedPrice ?? 'Coming Soon'}
          </Text>
          {!isComingSoon ? (
            <Text color={'placeholderColor'} fontSize={11}>
              {activeSize === 'tenPack' ? '10 kindling' : '3 kindling'}
            </Text>
          ) : null}
        </YStack>
      </XStack>

      <Text color={'placeholderColor'} fontSize={13} marginBottom={12}>
        {addOn.description} Each pack is a one-time purchase.
      </Text>

      <XStack gap={8} marginBottom={16}>
        <PackOption
          label="3-pack"
          price={addOn.threePackPrice}
          selected={activeSize === 'threePack'}
          disabled={!threePackAvailable}
          onPress={() => onSizeChange('threePack')}
        />
        <PackOption
          label="10-pack"
          price={addOn.tenPackPrice ?? 'Coming Soon'}
          selected={activeSize === 'tenPack'}
          disabled={!tenPackAvailable}
          onPress={() => onSizeChange('tenPack')}
        />
      </XStack>

      <Button
        variant="outline"
        size="md"
        disabled={isPurchasing || isComingSoon}
        onPress={() => onPurchase(selectedProductId)}
        borderColor={addOn.isAvailable ? 'placeholderColor' : 'borderColor'}
        opacity={isPurchasing || isComingSoon ? 0.65 : 1}
      >
        <XStack alignItems="center" gap={8}>
          {isPurchasing ? <Spinner size="small" color={'primary'} /> : null}
          <Text color={isComingSoon ? 'placeholderColor' : 'primary'} fontWeight="600">
            {isComingSoon ? 'Coming soon' : isPurchasing ? 'Processing...' : 'Buy kindling pack'}
          </Text>
        </XStack>
      </Button>
    </Card>
  )
}

function PlanBadge({ label }: { label: string }) {
  return (
    <YStack
      backgroundColor={'rgba(240, 171, 104, 0.13)'}
      borderColor={'secondary'}
      borderWidth={1}
      borderRadius={999}
      paddingHorizontal={8}
      paddingVertical={2}
    >
      <Text color={'secondary'} fontSize={10} fontWeight="700">
        {label}
      </Text>
    </YStack>
  )
}

interface BillingOptionProps {
  label: string
  price: string | null
  selected: boolean
  disabled: boolean
  onPress: () => void
}

function PackOption(props: BillingOptionProps) {
  return <BillingOption {...props} />
}

function BillingOption({ label, price, selected, disabled, onPress }: BillingOptionProps) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={{ flex: 1 }}
    >
      <YStack
        borderWidth={1}
        borderColor={selected ? 'primary' : 'borderColor'}
        backgroundColor={selected ? 'rgba(217, 119, 54, 0.13)' : 'backgroundHover'}
        borderRadius={10}
        paddingVertical={8}
        paddingHorizontal={10}
        opacity={disabled ? 0.55 : 1}
      >
        <Text color={'color'} fontSize={12} fontWeight="700">
          {label}
        </Text>
        <Text color={'placeholderColor'} fontSize={11} numberOfLines={1}>
          {price ?? 'Coming Soon'}
        </Text>
      </YStack>
    </Pressable>
  )
}
