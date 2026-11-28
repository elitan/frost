interface ProjectAvatarProps {
  name: string;
  size?: "sm" | "md";
}

export function ProjectAvatar({ name, size = "md" }: ProjectAvatarProps) {
  const letter = name.charAt(0).toUpperCase();
  const sizeClasses =
    size === "sm"
      ? "h-8 w-8 rounded-md text-xs"
      : "h-10 w-10 rounded-lg text-sm";

  return (
    <div
      aria-hidden="true"
      className={`${sizeClasses} flex shrink-0 items-center justify-center border border-neutral-800 bg-gradient-to-b from-neutral-800/90 to-neutral-900 font-semibold text-neutral-200 shadow-xs`}
    >
      {letter}
    </div>
  );
}
