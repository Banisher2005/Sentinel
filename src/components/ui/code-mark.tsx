import * as React from "react";
import { motion, useReducedMotion, useScroll, useTransform } from "framer-motion";
import { cn } from "@/lib/utils";

export const ScrollContainerContext =
  React.createContext<React.RefObject<HTMLElement> | null>(null);

export type CodeMarkProps = React.HTMLAttributes<HTMLElement>;

export const CodeMark = React.forwardRef<HTMLElement, CodeMarkProps>(
  ({ className, ...props }, ref) => (
    <code
      ref={ref}
      translate="no"
      className={cn("code-mark", className)}
      {...props}
    />
  )
);
CodeMark.displayName = "CodeMark";

export interface ScrollGlassHeaderProps {
  title: React.ReactNode;
  description?: React.ReactNode;
  tag?: React.ReactNode;
  urgentCopy?: React.ReactNode;
  actions?: React.ReactNode;
  children?: React.ReactNode;
  className?: string;
}

export function ScrollGlassHeader({
  title,
  description,
  tag,
  urgentCopy,
  actions,
  children,
  className,
}: ScrollGlassHeaderProps) {
  const containerRef = React.useContext(ScrollContainerContext);
  const { scrollY } = useScroll(
    containerRef ? { container: containerRef } : undefined
  );
  const frostOpacity = useTransform(scrollY, [0, 40], [0, 1]);
  const titleScale = useTransform(scrollY, [0, 64], [1, 0.985]);

  return (
    <header
      className={cn(
        "sticky top-0 z-20 mb-6 min-w-0 rounded-xl px-4 py-3.5",
        className
      )}
    >
      <motion.div
        aria-hidden="true"
        style={{ opacity: frostOpacity }}
        className="frost-header pointer-events-none absolute inset-0 rounded-xl"
      />
      <div className="relative z-10 flex min-w-0 flex-wrap items-center justify-between gap-3 sm:flex-nowrap">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2.5">
            <motion.h1
              style={{ scale: titleScale }}
              className="min-w-0 origin-left truncate font-display text-xl font-semibold tracking-tight text-foreground sm:text-2xl"
            >
              {title}
            </motion.h1>
            {tag ? (
              <span className="inline-flex shrink-0 items-center whitespace-nowrap rounded-full border border-primary/25 bg-primary/15 px-2.5 py-0.5 text-xs font-medium text-primary shadow-color-primary">
                {tag}
              </span>
            ) : null}
          </div>
          {description ? (
            <p className="min-w-0 text-sm font-normal text-muted-foreground">
              {description}
            </p>
          ) : null}
          {urgentCopy ? (
            <p className="min-w-0 text-xs font-medium text-primary">
              {urgentCopy}
            </p>
          ) : null}
        </div>
        {actions ? (
          <div className="flex shrink-0 items-center gap-2 whitespace-nowrap">
            {actions}
          </div>
        ) : null}
      </div>
      {children ? <div className="relative z-10 mt-3 min-w-0">{children}</div> : null}
    </header>
  );
}

export interface FadeGroupProps {
  children: React.ReactNode;
  className?: string;
  delay?: number;
}

export function FadeGroup({ children, className, delay = 0 }: FadeGroupProps) {
  const prefersReduced = useReducedMotion();
  const isJsdom =
    typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent);
  const skipAnimation = Boolean(prefersReduced) || isJsdom;

  return (
    <motion.div
      initial={skipAnimation ? false : { opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={
        skipAnimation
          ? { duration: 0 }
          : { duration: 0.16, delay, ease: [0.22, 1, 0.36, 1] }
      }
      className={cn("min-w-0", className)}
    >
      {children}
    </motion.div>
  );
}
