import {
  type AddProjectRemoteSource,
  type NewProjectPublishTarget,
} from "@t3tools/client-runtime/operations/projects";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import type { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { EyeIcon, EyeOffIcon, FolderGit2Icon, LinkIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { T, useGT, Var } from "gt-react";

import { sourceControlIcon } from "~/sourceControlPresentation";
import { ITEM_ICON_CLASS } from "./CommandPalette.logic";
import { RedactedLogin } from "./settings/SourceControlAccountSettings";
import { Button } from "./ui/button";
import { Kbd, KbdGroup } from "./ui/kbd";
import { PickerRowContent } from "./ui/picker-row-content";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";
import { textDirection } from "~/textDirection";

export function remoteProjectSourceIcon(
  source: AddProjectRemoteSource,
  className: string,
): ReactNode {
  if (source === "url") return <LinkIcon className={className} />;
  const Icon = sourceControlIcon(sourceControlClients.get(source));
  return <Icon className={className} />;
}

export function sourceControlHostIcon(
  definition: NewProjectPublishTarget["definition"],
  className: string,
): ReactNode {
  const Icon = sourceControlIcon(definition);
  return <Icon className={className} />;
}

/** The input's trailing submit button for the add-project, clone, and new-project flows. */
export function CommandPaletteSubmitButton(props: {
  readonly id: string;
  readonly label: ReactNode;
  readonly shortcutLabel: string;
  readonly ariaLabel: string;
  readonly tooltip: ReactNode;
  readonly disabled: boolean;
  readonly onSubmit: () => void;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <Button
          id={props.id}
          variant="outline"
          size="xs"
          className="absolute inset-e-2.5 top-1/2 -translate-y-1/2"
          aria-label={props.ariaLabel}
          disabled={props.disabled}
          onMouseDown={(event) => {
            event.preventDefault();
          }}
          onClick={props.onSubmit}
        />
      }
      label={props.tooltip}
    >
      <span>{props.label}</span>
      <KbdGroup className="pointer-events-none -me-0.5">
        <Kbd>{props.shortcutLabel}</Kbd>
      </KbdGroup>
    </SharedTooltipTrigger>
  );
}

/**
 * Picks which host a new project publishes to. The row it sits in toggles on click, so the
 * picker keeps its clicks to itself. The row also cancels pointerdown to keep focus in the
 * input, which drops the mousedown Select opens on, so the picker opens on click instead.
 */
export function NewProjectPublishHostPicker(props: {
  readonly disabled: boolean;
  readonly targets: ReadonlyArray<NewProjectPublishTarget>;
  readonly value: SourceControlProviderKind;
  readonly onValueChange: (kind: SourceControlProviderKind) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <span
      className="flex"
      onClick={(event) => {
        event.stopPropagation();
        // React bubbles the popup's clicks here through its portal; only the
        // trigger opens the picker.
        if (!event.currentTarget.contains(event.target as Node)) return;
        if (!props.disabled) setOpen(true);
      }}
    >
      <Select
        disabled={props.disabled}
        open={open}
        onOpenChange={setOpen}
        value={props.value}
        onValueChange={(kind) => {
          if (kind !== null) props.onValueChange(kind);
        }}
      >
        <SelectTrigger size="xs" variant="ghost" aria-label={gt`Host for the new repository`}>
          <SelectValue>
            {(kind: SourceControlProviderKind) => sourceControlClients.get(kind).label}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup align="end" alignItemWithTrigger={false}>
          {props.targets.map((target) => (
            <SelectItem key={target.definition.kind} hideIndicator value={target.definition.kind}>
              <span className="inline-flex items-center gap-1.5">
                {sourceControlHostIcon(target.definition, "size-3.5")}
                {target.definition.label}
              </span>
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </span>
  );
}

// A login is never empty, so it cannot collide with a real account.
const DEFAULT_ACCOUNT_VALUE = "";

/** Which signed-in GitHub account an added or cloned project reads as; null keeps the default. */
export function AddProjectGitHubAccountPicker(props: {
  readonly host: string;
  readonly logins: ReadonlyArray<string>;
  readonly value: string | null;
  readonly disabled: boolean;
  readonly onValueChange: (login: string | null) => void;
}) {
  const gt = useGT();
  const [revealed, setRevealed] = useState(false);
  return (
    <div className="flex shrink-0 items-center gap-2 px-4 pt-2 pb-1">
      <span className="min-w-0 truncate text-muted-foreground text-xs">
        <T>
          GitHub account on <Var>{props.host}</Var>
        </T>
      </span>
      <Select
        disabled={props.disabled}
        value={props.value ?? DEFAULT_ACCOUNT_VALUE}
        onValueChange={(login) => {
          if (typeof login === "string") {
            props.onValueChange(login === DEFAULT_ACCOUNT_VALUE ? null : login);
          }
        }}
      >
        <SelectTrigger size="xs" variant="ghost" aria-label={gt`GitHub account`}>
          <SelectValue>
            {(login: string) =>
              login === DEFAULT_ACCOUNT_VALUE ? (
                gt`Default account`
              ) : (
                <RedactedLogin revealed={revealed} account={login} />
              )
            }
          </SelectValue>
        </SelectTrigger>
        <SelectPopup alignItemWithTrigger={false}>
          <SelectItem hideIndicator value={DEFAULT_ACCOUNT_VALUE}>
            <T>Default account</T>
          </SelectItem>
          {props.logins.map((login, index) => (
            <SelectItem key={login} hideIndicator value={login}>
              <RedactedLogin
                revealed={revealed}
                account={login}
                label={gt`Account ${{ number: index + 1 }}`}
              />
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      <Button
        size="icon-xs"
        variant="ghost-muted"
        onClick={() => setRevealed((current) => !current)}
        aria-label={revealed ? gt`Hide GitHub accounts` : gt`Reveal GitHub accounts`}
        aria-pressed={revealed}
      >
        {revealed ? <EyeOffIcon /> : <EyeIcon />}
      </Button>
    </div>
  );
}

export function NewProjectSummary(props: {
  readonly name: string;
  readonly pathPreview: string;
  readonly projectsRoot: string | null;
  readonly environmentLabel: string | null;
}) {
  const gt = useGT();
  const environment = props.environmentLabel;
  return (
    <div className="p-2 pb-0">
      <div className="flex min-h-8 items-center rounded-sm px-2 py-1.5">
        <PickerRowContent
          variant="palette"
          icon={<FolderGit2Icon className={ITEM_ICON_CLASS} />}
          title={
            <span className="truncate" dir={textDirection(props.name)}>
              {props.name.length > 0 ? props.name : gt`New project`}
            </span>
          }
          description={
            <span className="truncate text-muted-foreground/85 text-xs">
              {props.name.length > 0
                ? environment === null
                  ? gt`Creates ${{ path: props.pathPreview }}`
                  : gt`Creates ${{ path: props.pathPreview }} on ${{ environment }}`
                : environment === null
                  ? gt`Goes in ${{ root: String(props.projectsRoot) }}`
                  : gt`Goes in ${{ root: String(props.projectsRoot) }} on ${{ environment }}`}
            </span>
          }
        />
      </div>
    </div>
  );
}

export function RemoteRepositorySummary(props: {
  readonly source: AddProjectRemoteSource;
  readonly title: string;
  readonly description: string;
}) {
  return (
    <div className="shrink-0 p-2 pb-0">
      <div className="px-2 py-1.5 font-medium text-muted-foreground text-xs">
        <T>Repository</T>
      </div>
      <div className="flex min-h-8 items-center rounded-sm px-2 py-1.5">
        <PickerRowContent
          variant="palette"
          icon={remoteProjectSourceIcon(props.source, ITEM_ICON_CLASS)}
          title={
            <span dir="auto" className="truncate">
              {props.title}
            </span>
          }
          description={
            <span className="truncate text-muted-foreground/85 text-xs">{props.description}</span>
          }
        />
      </div>
    </div>
  );
}
