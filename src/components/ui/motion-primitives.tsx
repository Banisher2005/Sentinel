import * as React from "react";
import {
  animate,
  motion,
  useReducedMotion,
  useScroll,
  useSpring,
  type HTMLMotionProps,
} from "framer-motion";
import { ScrollContainerContext } from "@/components/ui/code-mark";
import { cn } from "@/lib/utils";

const EXPO_EASE = [0.22, 1, 0.36, 1] as const;

function useCanRevealEntrance(): boolean {
  const prefersReduced = useReducedMotion();
  if (prefersReduced) return false;
  if (typeof window === "undefined") return false;
  if (typeof window.IntersectionObserver !== "function") return false;
  if (typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent)) {
    return false;
  }
  return true;
}

function isJsdomEnvironment(): boolean {
  return typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent);
}

export interface ScrollProgressRailProps {
  className?: string;
}

export function ScrollProgressRail({ className }: ScrollProgressRailProps) {
  const containerRef = React.useContext(ScrollContainerContext);
  const prefersReduced = useReducedMotion();
  const { scrollYProgress } = useScroll(
    containerRef ? { container: containerRef } : undefined
  );
  const smoothProgress = useSpring(scrollYProgress, {
    stiffness: 280,
    damping: 32,
    restDelta: 0.001,
  });

  return (
    <motion.div
      aria-hidden="true"
      style={{ scaleX: prefersReduced ? scrollYProgress : smoothProgress }}
      className={cn(
        "pointer-events-none fixed inset-x-0 top-0 z-50 h-[2px] origin-left bg-primary will-change-transform",
        className
      )}
    />
  );
}

export interface SpotlightBentoCardProps extends HTMLMotionProps<"div"> {
  delay?: number;
  children?: React.ReactNode;
}

export const SpotlightBentoCard = React.forwardRef<
  HTMLDivElement,
  SpotlightBentoCardProps
>(({ className, children, delay = 0, onMouseMove, ...props }, ref) => {
  const canReveal = useCanRevealEntrance();
  const prefersReduced = useReducedMotion();

  const handleMouseMove = React.useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      onMouseMove?.(event);
      if (prefersReduced) return;
      if (
        typeof window !== "undefined" &&
        window.matchMedia?.("(hover: none)").matches
      ) {
        return;
      }
      const target = event.currentTarget;
      const rect = target.getBoundingClientRect();
      target.style.setProperty("--spot-x", `${event.clientX - rect.left}px`);
      target.style.setProperty("--spot-y", `${event.clientY - rect.top}px`);
    },
    [onMouseMove, prefersReduced]
  );

  return (
    <motion.div
      ref={ref}
      onMouseMove={handleMouseMove}
      initial={canReveal ? { opacity: 0, y: 12 } : false}
      whileInView={canReveal ? { opacity: 1, y: 0 } : undefined}
      viewport={canReveal ? { once: true, amount: "some" } : undefined}
      transition={
        canReveal
          ? { duration: 0.22, delay, ease: EXPO_EASE }
          : { duration: 0 }
      }
      className={cn("spotlight-card rounded-xl text-card-foreground", className)}
      {...props}
    >
      {children}
    </motion.div>
  );
});
SpotlightBentoCard.displayName = "SpotlightBentoCard";

export interface ScrollRevealProps extends HTMLMotionProps<"div"> {
  delay?: number;
  children?: React.ReactNode;
}

export const ScrollReveal = React.forwardRef<HTMLDivElement, ScrollRevealProps>(
  ({ className, children, delay = 0, ...props }, ref) => {
    const canReveal = useCanRevealEntrance();

    return (
      <motion.div
        ref={ref}
        initial={canReveal ? { opacity: 0, y: 14 } : false}
        whileInView={canReveal ? { opacity: 1, y: 0 } : undefined}
        viewport={canReveal ? { once: true, amount: "some" } : undefined}
        transition={
          canReveal
            ? { duration: 0.24, delay, ease: EXPO_EASE }
            : { duration: 0 }
        }
        className={cn("min-w-0", className)}
        {...props}
      >
        {children}
      </motion.div>
    );
  }
);
ScrollReveal.displayName = "ScrollReveal";

export interface AnimatedCounterProps {
  value: number;
  format?: (value: number) => string;
  decimals?: number;
  prefix?: string;
  suffix?: string;
  duration?: number;
  className?: string;
}

export function AnimatedCounter({
  value,
  format,
  decimals = 0,
  prefix = "",
  suffix = "",
  duration = 0.45,
  className,
}: AnimatedCounterProps) {
  const prefersReduced = useReducedMotion();
  const skipAnimation = Boolean(prefersReduced) || isJsdomEnvironment();
  const safeTarget = Number.isFinite(value) ? value : 0;

  const [displayValue, setDisplayValue] = React.useState<number>(() =>
    skipAnimation ? safeTarget : 0
  );
  const currentRef = React.useRef<number>(skipAnimation ? safeTarget : 0);

  React.useEffect(() => {
    if (skipAnimation) {
      currentRef.current = safeTarget;
      setDisplayValue(safeTarget);
      return;
    }

    const controls = animate(currentRef.current, safeTarget, {
      duration,
      ease: EXPO_EASE,
      onUpdate: (latest) => {
        currentRef.current = latest;
        setDisplayValue(latest);
      },
      onComplete: () => {
        currentRef.current = safeTarget;
        setDisplayValue(safeTarget);
      },
    });

    return () => {
      controls.stop();
    };
  }, [safeTarget, duration, skipAnimation]);

  const formatted = React.useMemo(() => {
    const rounded =
      decimals > 0
        ? Number(displayValue.toFixed(decimals))
        : Math.round(displayValue);
    if (format) {
      return format(rounded);
    }
    const numberStr = new Intl.NumberFormat(undefined, {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    }).format(rounded);
    return `${prefix}${numberStr}${suffix}`;
  }, [displayValue, decimals, format, prefix, suffix]);

  return (
    <span className={cn("tabular-nums slashed-zero", className)}>
      {formatted}
    </span>
  );
}
