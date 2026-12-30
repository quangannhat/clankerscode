import { Predicate, Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { AlertDialog, Button, Checkbox, Collapsible, Select, ToggleGroup } from "effect/ui/kit";
import type { DashboardAction, Schedule } from "../../domain/dashboard.ts";
import { IssueKey, Proof } from "../../domain/ticket.ts";
import { formatTime } from "../dashboardState.ts";

export const ExternalLink = <M>(h: Html.H<M>, href: string, label: string) =>
  h.a.attrs({ href, target: "_blank", rel: "noreferrer" }).children(label);

export const ScheduleLine = <M>(
  h: Html.H<M>,
  options: {
    readonly name: string;
    readonly schedule: Schedule;
    readonly disabled: boolean;
    readonly onToggle: (action: DashboardAction) => M;
  },
) => {
  const paused = options.schedule.state._tag === "Paused";
  const action: DashboardAction = {
    _tag: "SetPaused",
    scheduleId: options.schedule.id,
    paused: !paused,
  };
  return h.div.class("schedule").children(
    h.span
      .class("muted")
      .children(
        options.schedule.state._tag === "Paused"
          ? `${options.name} is paused`
          : `${options.name}: next ${formatTime(options.schedule.state.nextRunAt)}`,
      ),
    Button(h, {
      props: { disabled: options.disabled },
      onPress: options.onToggle(action),
    }).children(paused ? "Resume" : "Pause"),
  );
};

export const CheckPill = <M>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly label: string;
    readonly value?: string;
    readonly parent?: boolean;
  },
) =>
  h.label
    .key(options.key)
    .class("checkbox-pill")
    .children(
      Checkbox(h, {
        key: options.key,
        props: options.parent ? { parent: true } : { value: options.value ?? options.key },
        view: (cb) =>
          cb
            .root(h.button.class("checkbox-box"))
            .children(
              cb
                .indicator(h.span.class("checkbox-indicator"))
                .children(cb.indeterminate ? "–" : cb.checked ? "✓" : ""),
            ),
      }),
      h.span(options.label),
    );

export const FilterToggleGroup = <M>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly label: string;
    readonly value: string;
    readonly items: ReadonlyArray<{ readonly value: string; readonly label: string }>;
    readonly onChange: (value: string | undefined) => M;
  },
) =>
  ToggleGroup(h, {
    key: options.key,
    props: {
      value: [options.value],
      items: options.items.map(({ value }) => ({ value })),
    },
    onEmit: ({ value }) => options.onChange(value[0]),
    view: (group) =>
      group
        .root(h.div.class("filter-group").attr("aria-label", options.label))
        .children(
          options.items.map(({ value, label }) =>
            group.item({ element: h.button.key(value).class("pill"), value }).children(label),
          ),
        ),
  });

export const ProjectSelect = <M>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly label: string;
    readonly open: boolean;
    readonly value: string | null;
    readonly items: ReadonlyArray<{ readonly value: string; readonly label: string }>;
    readonly onOpenChange: (open: boolean) => M;
    readonly onPick: (value: string | null) => M;
  },
) =>
  Select(h, {
    key: options.key,
    props: {
      open: options.open,
      value: options.value,
      items: options.items,
      placeholder: "Choose a project…",
    },
    onEmit: {
      RequestedOpen: () => options.onOpenChange(true),
      RequestedClose: () => options.onOpenChange(false),
      Picked: ({ value }) => options.onPick(Predicate.isString(value) ? value : null),
      Settled: () => undefined,
    },
    view: (select) =>
      h.div.class("select-root").children(
        select
          .trigger(h.button.class("select-trigger").attr("aria-label", options.label))
          .children(
            select.value(h.span.class("select-value")),
            select.icon(h.span.class("select-icon")).children("▾"),
          ),
        select.mounted &&
          select.positioner(h.div.class("select-positioner")).children(
            select.popup(h.div.class("select-popup")).children(
              select.list(h.div.class("select-list")).children(
                options.items.map((item) =>
                  select
                    .item({
                      element: h.div.key(item.value).class("select-item"),
                      value: item.value,
                    })
                    .children(select.itemText(h.div).children(item.label)),
                ),
              ),
            ),
          ),
      ),
  });

export const ConfirmDialog = <M>(
  h: Html.H<M>,
  options: {
    readonly open: boolean;
    readonly title: string;
    readonly description: string;
    readonly confirmLabel: string;
    readonly cancelLabel?: string;
    readonly confirmDisabled?: boolean;
    readonly onCancel: () => M;
    readonly onConfirm: () => M;
  },
) =>
  AlertDialog(h, {
    props: { open: options.open },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => options.onCancel(),
      Settled: () => undefined,
    },
    view: (dialog) =>
      h.div.style({ display: "contents" }).children(
        dialog.portal(h.div)?.children(
          dialog.backdrop(h.div.class("dialog-backdrop")),
          dialog.viewport(h.div.class("dialog-viewport")).children(
            dialog.popup(h.div.class("dialog-popup")).children(
              dialog.title(h.h2).children(options.title),
              dialog.description(h.p.class("muted")).children(options.description),
              h.div.class("dialog-actions").children(
                dialog.initialFocus(dialog.close(h.button)).children(options.cancelLabel ?? "Keep"),
                Button(h, {
                  props: { disabled: options.confirmDisabled ?? false },
                  onPress: options.onConfirm(),
                }).children(options.confirmLabel),
              ),
            ),
          ),
        ),
      ),
  });

const ProofPanelMessage = UiSchema.TaggedEnum({
  Toggled: { open: Schema.Boolean },
});

export const ProofPanel = Html.component({
  name: "ProofPanel",
  props: Schema.Struct({ issueKey: IssueKey, proof: Proof }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: ProofPanelMessage,
}).make({
  init: () => ({ open: false }),
  update: {
    Toggled: ($, { open }) => $.evolve({ open }),
  },
  view: (h, model) => {
    const { issueKey, proof } = h.props;
    return Collapsible(h, {
      props: { open: model.open },
      onEmit: {
        Toggled: ({ open }) => ProofPanelMessage.Toggled({ open }),
        Settled: () => undefined,
      },
      view: (collapsible) =>
        collapsible.root(h.div.class("proof")).children(
          collapsible
            .trigger(h.button.class("proof-trigger"))
            .children(collapsible.open ? "Hide proof" : "Proof"),
          collapsible.panel(h.div.class("proof-panel"))?.children(
            h.p(proof.summary),
            h.h4("Checks the agent ran"),
            proof.checks.length === 0
              ? h.p.class("muted").children("None reported")
              : h.ul
                  .class("checks")
                  .children(
                    proof.checks.map((check, index) =>
                      h.li
                        .key(String(index))
                        .children(
                          h.span
                            .class("outcome", `outcome-${check.outcome}`)
                            .children(check.outcome),
                          h.code(check.name),
                          h.span.class("muted").children(check.details),
                        ),
                    ),
                  ),
            proof.artifacts.length > 0 && h.h4("Artifacts"),
            h.div.class("artifacts").children(
              proof.artifacts.map((artifact, index) => {
                const src = `/proof/${issueKey}/${index}`;
                return h.figure
                  .key(String(index))
                  .children(
                    artifact.kind === "screenshot" &&
                      h.a
                        .attrs({ href: src, target: "_blank" })
                        .children(h.img.attrs({ src, alt: artifact.description, loading: "lazy" })),
                    h.figcaption(ExternalLink(h, src, artifact.description || artifact.path)),
                  );
              }),
            ),
            h.h4(`${proof.changedFiles.length} changed files`),
            h.ul
              .class("files")
              .children(proof.changedFiles.map((file) => h.li.key(file).children(h.code(file)))),
          ),
        ),
    });
  },
});
