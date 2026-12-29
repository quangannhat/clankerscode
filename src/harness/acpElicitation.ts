import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import {
  NonBlankString,
  QuestionItem,
  QuestionOption,
  type QuestionAnswer,
} from "./userRequests.ts";

const ChoiceEntrySchema = Schema.Struct({
  const: Schema.String,
  title: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
});
type ChoiceEntry = typeof ChoiceEntrySchema.Type;

const PropertySchema = Schema.Struct({
  type: Schema.Literals(["string", "boolean", "array", "number", "integer"]),
  title: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  enum: Schema.optionalKey(Schema.Array(Schema.String)),
  oneOf: Schema.optionalKey(Schema.Array(ChoiceEntrySchema)),
  items: Schema.optionalKey(
    Schema.Struct({
      type: Schema.optionalKey(Schema.String),
      enum: Schema.optionalKey(Schema.Array(Schema.String)),
      anyOf: Schema.optionalKey(Schema.Array(ChoiceEntrySchema)),
    }),
  ),
});
type FormProperty = typeof PropertySchema.Type;

const ElicitationFormParamsSchema = Schema.Struct({
  mode: Schema.Literal("form"),
  message: Schema.optionalKey(Schema.String),
  requestedSchema: Schema.Struct({
    properties: Schema.Record(Schema.String, PropertySchema),
    required: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
});

const decodeFormParams = Schema.decodeUnknownOption(ElicitationFormParamsSchema);
const decodeNonBlank = Schema.decodeUnknownOption(NonBlankString);

const ASK_QUESTION_KEY = /^q(\d+)$/;
/** `agy` uses `_other`, OpenCode `_custom`. */
const OTHER_SUFFIXES = ["_other", "__other", "_custom"] as const;

export type ElicitationContentValue = string | number | boolean | ReadonlyArray<string>;

export type ElicitationResponse =
  | {
      readonly action: "accept";
      readonly content: Readonly<Record<string, ElicitationContentValue>>;
    }
  | { readonly action: "decline" }
  | { readonly action: "cancel" };

export interface ParsedAcpElicitation {
  readonly questions: readonly [QuestionItem, ...Array<QuestionItem>];
  readonly buildResponse: (answers: ReadonlyArray<QuestionAnswer>) => ElicitationResponse;
}

interface BuiltChoices {
  readonly options: ReadonlyArray<QuestionOption>;
  readonly labelToValue: ReadonlyMap<string, string>;
}

const buildDistinctChoices = (entries: ReadonlyArray<ChoiceEntry>): BuiltChoices => {
  const baseLabels = entries.map((entry) => {
    const titled = entry.title?.trim();
    if (Predicate.isString(titled) && titled.length > 0) return titled;
    const raw = entry.const.trim();
    return raw.length > 0 ? raw : JSON.stringify(entry.const);
  });
  const counts = new Map<string, number>();
  for (const label of baseLabels) {
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const used = new Set<string>();
  for (const label of baseLabels) {
    if (counts.get(label) === 1) used.add(label);
  }
  const labelToValue = new Map<string, string>();
  const options: Array<QuestionOption> = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const base = baseLabels[i]!;
    let label = base;
    if ((counts.get(base) ?? 0) > 1) {
      let suffix = i + 1;
      label = `${base} (${suffix})`;
      while (used.has(label)) {
        suffix += 1;
        label = `${base} (${suffix})`;
      }
    }
    used.add(label);
    const validLabel = Option.getOrElse(decodeNonBlank(label), () =>
      NonBlankString.make(`Option ${i + 1}`),
    );
    labelToValue.set(validLabel, entry.const);
    const desc = entry.description?.trim();
    options.push(
      Predicate.isString(desc) && desc.length > 0
        ? QuestionOption.make({ label: validLabel, description: desc })
        : QuestionOption.make({ label: validLabel }),
    );
  }
  return { options, labelToValue };
};

const extractChoices = (property: FormProperty): Option.Option<BuiltChoices> => {
  if (property.type === "boolean") {
    return Option.some(
      buildDistinctChoices([
        { const: "true", title: "Yes" },
        { const: "false", title: "No" },
      ]),
    );
  }
  if (property.type === "string") {
    if (Predicate.isNotUndefined(property.oneOf)) {
      return property.oneOf.length > 0
        ? Option.some(buildDistinctChoices(property.oneOf))
        : Option.none();
    }
    if (Predicate.isNotUndefined(property.enum)) {
      return property.enum.length > 0
        ? Option.some(buildDistinctChoices(property.enum.map((v) => ({ const: v }))))
        : Option.none();
    }
    return Option.none();
  }
  if (property.type === "array") {
    const items = property.items;
    if (Predicate.isUndefined(items)) return Option.none();
    if (Predicate.isNotUndefined(items.anyOf) && items.anyOf.length > 0) {
      return Option.some(buildDistinctChoices(items.anyOf));
    }
    if (Predicate.isNotUndefined(items.enum) && items.enum.length > 0) {
      return Option.some(buildDistinctChoices(items.enum.map((v) => ({ const: v }))));
    }
    return Option.none();
  }
  return Option.none();
};

const isPlainTextField = (property: FormProperty): boolean =>
  property.type === "string" &&
  Predicate.isUndefined(property.enum) &&
  Predicate.isUndefined(property.oneOf);

interface ParsedField {
  readonly key: string;
  readonly id: NonBlankString;
  readonly property: FormProperty;
  readonly otherKey: string | undefined;
  readonly choices: BuiltChoices | undefined;
  readonly question: QuestionItem;
}

/**
 * Parses an ACP `elicitation/create` (`mode: "form"`) request into harness-neutral
 * `QuestionItem`s and a response builder. Handles the `qN` question forms
 * of Antigravity and OpenCode, with their free-text companions (`qN_other`, `qN_custom`), as well as general
 * enum/oneOf/anyOf/boolean/text/number fields.
 */
export const parseAcpElicitationForm = (params: unknown): Option.Option<ParsedAcpElicitation> => {
  const decoded = decodeFormParams(params);
  if (Option.isNone(decoded)) return Option.none();

  const { message, requestedSchema } = decoded.value;
  const { properties } = requestedSchema;
  const required = new Set(requestedSchema.required ?? []);

  // Pair free-text companions with choice fields.
  const companions = new Map<string, string>();
  for (const [key, property] of Object.entries(properties)) {
    const hasChoices =
      property.type === "array" ||
      (property.type === "string" &&
        (Predicate.isNotUndefined(property.oneOf) || Predicate.isNotUndefined(property.enum)));
    if (!hasChoices) continue;
    const match = OTHER_SUFFIXES.map((suffix) => `${key}${suffix}`).find((candidate) => {
      const other = properties[candidate];
      return Predicate.isNotUndefined(other) && isPlainTextField(other) && !required.has(candidate);
    });
    if (Predicate.isNotUndefined(match)) {
      companions.set(key, match);
    }
  }
  const folded = new Set(companions.values());
  const rawKeys = Object.keys(properties).filter((key) => !folded.has(key));
  if (rawKeys.length === 0) return Option.none();

  const keys = rawKeys.every((k) => ASK_QUESTION_KEY.test(k))
    ? [...rawKeys].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
    : rawKeys;

  const parsedFields: Array<ParsedField> = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    const property = properties[key]!;
    const idOpt = decodeNonBlank(key);
    if (Option.isNone(idOpt)) return Option.none();

    const choicesOpt = extractChoices(property);
    if (property.type === "array" && Option.isNone(choicesOpt)) return Option.none();
    if (
      property.type === "string" &&
      (Predicate.isNotUndefined(property.oneOf) || Predicate.isNotUndefined(property.enum)) &&
      Option.isNone(choicesOpt)
    ) {
      return Option.none();
    }

    const choices = Option.getOrUndefined(choicesOpt);
    const otherKey = companions.get(key);
    const title = property.title?.trim() ?? "";
    const description = property.description?.trim() ?? "";
    const formMessage = message?.trim() ?? "";

    // Antigravity puts the question in `title` with no `description` and a count in `message`.
    const questionText =
      description.length > 0
        ? description
        : title.length > 0
          ? title
          : formMessage.length > 0
            ? formMessage
            : key;
    const headerText = description.length > 0 && title.length > 0 ? title : `Question ${i + 1}`;

    const validQuestion = Option.getOrElse(decodeNonBlank(questionText), () => idOpt.value);
    const validHeader = Option.getOrUndefined(decodeNonBlank(headerText));

    const allowFreeText = Predicate.isUndefined(choices) || Predicate.isNotUndefined(otherKey);
    const item = Predicate.isNotUndefined(validHeader)
      ? QuestionItem.make({
          id: idOpt.value,
          header: validHeader,
          question: validQuestion,
          options: choices ? [...choices.options] : [],
          multiSelect: property.type === "array",
          allowFreeText,
        })
      : QuestionItem.make({
          id: idOpt.value,
          question: validQuestion,
          options: choices ? [...choices.options] : [],
          multiSelect: property.type === "array",
          allowFreeText,
        });

    parsedFields.push({ key, id: idOpt.value, property, otherKey, choices, question: item });
  }

  const questions = parsedFields.map((f) => f.question);
  if (!Arr.isReadonlyArrayNonEmpty(questions)) return Option.none();

  const buildResponse = (answers: ReadonlyArray<QuestionAnswer>): ElicitationResponse => {
    const content: Record<string, ElicitationContentValue> = {};
    for (const field of parsedFields) {
      const answer = answers.find((a) => a.questionId === field.id);
      const selectedLabels = answer?.selectedLabels ?? [];
      const freeText = answer?.freeText?.trim() ?? "";
      const hasAny = selectedLabels.length > 0 || freeText.length > 0;

      if (!hasAny) {
        if (required.has(field.key)) return { action: "cancel" };
        continue;
      }

      if (Predicate.isUndefined(field.choices)) {
        const textValue = freeText.length > 0 ? freeText : (selectedLabels[0] ?? "");
        if (field.property.type === "number" || field.property.type === "integer") {
          const parsed = Number(textValue);
          if (
            !Number.isFinite(parsed) ||
            (field.property.type === "integer" && !Number.isInteger(parsed))
          ) {
            if (required.has(field.key)) return { action: "cancel" };
            continue;
          }
          content[field.key] = parsed;
        } else {
          content[field.key] = textValue;
        }
        continue;
      }

      if (field.property.type === "boolean") {
        const raw = field.choices.labelToValue.get(selectedLabels[0] ?? "");
        if (raw === "true" || raw === "false") {
          content[field.key] = raw === "true";
        } else if (required.has(field.key)) {
          return { action: "cancel" };
        }
        continue;
      }

      if (field.property.type === "array") {
        const mapped: Array<string> = [];
        for (const label of selectedLabels) {
          const value = field.choices.labelToValue.get(label);
          if (Predicate.isNotUndefined(value) && !mapped.includes(value)) {
            mapped.push(value);
          }
        }
        if (mapped.length > 0) {
          content[field.key] = mapped;
        }
        if (Predicate.isNotUndefined(field.otherKey) && freeText.length > 0) {
          content[field.otherKey] = freeText;
        }
        if (
          required.has(field.key) &&
          !Object.hasOwn(content, field.key) &&
          !(Predicate.isNotUndefined(field.otherKey) && Object.hasOwn(content, field.otherKey))
        ) {
          return { action: "cancel" };
        }
        continue;
      }

      // Single-choice string
      const firstLabel = selectedLabels[0];
      const mappedValue = Predicate.isNotUndefined(firstLabel)
        ? field.choices.labelToValue.get(firstLabel)
        : undefined;
      if (Predicate.isNotUndefined(mappedValue)) {
        content[field.key] = mappedValue;
      }
      if (Predicate.isNotUndefined(field.otherKey) && freeText.length > 0) {
        content[field.otherKey] = freeText;
      }
      if (
        required.has(field.key) &&
        !Object.hasOwn(content, field.key) &&
        !(Predicate.isNotUndefined(field.otherKey) && Object.hasOwn(content, field.otherKey))
      ) {
        return { action: "cancel" };
      }
    }
    return { action: "accept", content };
  };

  return Option.some({ questions, buildResponse });
};
