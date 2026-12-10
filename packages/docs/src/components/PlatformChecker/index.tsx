import React, { useId, useState } from "react";
import Link from "@docusaurus/Link";
import useIsBrowser from "@docusaurus/useIsBrowser";
import { CircleAlert, CircleCheck, CircleX } from "lucide-react";

import {
  FRAMEWORKS,
  HOSTS,
  PLATFORMS,
  type Device,
  type DocLink,
  type Fact,
  type FrameworkId,
  type Host,
  type Platform,
} from "./platforms";
import styles from "./styles.module.css";

type Verdict = "yes" | "limited" | "no";

interface Option<T extends string = string> {
  id: T;
  label: string;
}

interface Answer {
  verdict: Verdict;
  requirements: Fact[];
  limits: Fact[];
  frameworkNotes: Fact[];
  docs: DocLink[];
}

const VERDICTS: Record<Verdict, { title: string; className: string; Icon: typeof CircleCheck }> = {
  yes: { title: "Yes", className: styles.yes, Icon: CircleCheck },
  limited: { title: "Yes, with limits", className: styles.limited, Icon: CircleAlert },
  no: { title: "No", className: styles.no, Icon: CircleX },
};

const REACT_FRAMEWORKS: FrameworkId[] = ["react-native", "expo"];

function topLevelChoices(): Option[] {
  const seen = new Set<string>();
  const options: Option[] = [];
  for (const platform of PLATFORMS) {
    const id = platform.group ?? platform.id;
    if (seen.has(id)) continue;
    seen.add(id);
    options.push({ id, label: platform.group ?? platform.label });
  }
  return options;
}

function platformsIn(choice: string): Platform[] {
  return PLATFORMS.filter((platform) => (platform.group ?? platform.id) === choice);
}

function pick<T extends { id: string }>(items: T[], id: string): T {
  return items.find((item) => item.id === id) ?? items[0];
}

function answerFor(platform: Platform, device: Device, framework: FrameworkId, host: Host): Answer {
  const docs = [platform.section, ...(platform.docs ?? []), ...(device.docs ?? [])];
  if (!device.hosts.includes(host)) {
    return {
      verdict: "no",
      requirements: device.unsupportedHost ? [device.unsupportedHost] : [],
      limits: [],
      frameworkNotes: [],
      docs,
    };
  }
  const limits = [...(platform.limits ?? []), ...(device.limits ?? [])];
  const reactNote = REACT_FRAMEWORKS.includes(framework) ? device.reactNative : undefined;
  return {
    verdict: limits.length > 0 ? "limited" : "yes",
    requirements: [
      ...(platform.requirements ?? []),
      ...device.requirements,
      ...(device.hostRequirements?.[host] ?? []),
    ],
    limits,
    frameworkNotes: reactNote ? [reactNote] : [],
    docs,
  };
}

function summary(platform: Platform, device: Device, framework: FrameworkId, host: Host): string {
  const kind = framework === "native" || framework === "web" ? framework : FRAMEWORKS[framework];
  const app = platform.group ? `${kind} ${platform.label} app` : `${kind} app`;
  const article = /^[AEIOU]/i.test(app) ? "An" : "A";
  return `${article} ${app} on ${device.name}, from ${pick(HOSTS, host).label}`;
}

function TextWithCode({ text }: { text: string }): React.JSX.Element {
  const parts = text.split("`");
  return (
    <>{parts.map((part, index) => (index % 2 === 1 ? <code key={index}>{part}</code> : part))}</>
  );
}

function linkSeparator(index: number, count: number): string {
  if (index === 0) return "";
  return index === count - 1 ? " and " : ", ";
}

function LinkList({ links }: { links: DocLink[] }): React.JSX.Element {
  return (
    <>
      {links.map((link, index) => (
        <React.Fragment key={link.to}>
          {linkSeparator(index, links.length)}
          <Link to={link.to}>{link.label}</Link>
        </React.Fragment>
      ))}
    </>
  );
}

function FactItem({ fact }: { fact: Fact }): React.JSX.Element {
  return (
    <li>
      <TextWithCode text={fact.text} />
      {fact.links ? (
        <>
          {" See "}
          <LinkList links={fact.links} />.
        </>
      ) : null}
    </li>
  );
}

function FactList({ title, facts }: { title: string; facts: Fact[] }): React.JSX.Element | null {
  if (facts.length === 0) return null;
  return (
    <div className={styles.factGroup}>
      <p className={styles.factTitle}>{title}</p>
      <ul className={styles.facts}>
        {facts.map((fact) => (
          <FactItem key={fact.text} fact={fact} />
        ))}
      </ul>
    </div>
  );
}

function ChoiceRow<T extends string>({
  legend,
  options,
  value,
  onChange,
}: {
  legend: string;
  options: Option<T>[];
  value: T;
  onChange: (id: T) => void;
}): React.JSX.Element {
  const name = useId();
  const isBrowser = useIsBrowser();
  return (
    <fieldset className={styles.row}>
      <legend className={styles.legend}>{legend}</legend>
      <div className={styles.choices}>
        {options.map((option) => (
          <label key={option.id} className={styles.choice}>
            <input
              type="radio"
              name={name}
              value={option.id}
              checked={option.id === value}
              disabled={!isBrowser}
              onChange={() => onChange(option.id)}
            />
            <span>{option.label}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function Result({ answer, title }: { answer: Answer; title: string }): React.JSX.Element {
  const verdict = VERDICTS[answer.verdict];
  return (
    <div className={styles.result} aria-live="polite">
      <div className={`${styles.verdict} ${verdict.className}`}>
        <verdict.Icon size={20} aria-hidden="true" />
        <span>{verdict.title}</span>
      </div>
      <p className={styles.summary}>{title}</p>
      <FactList
        title={answer.verdict === "no" ? "Why" : "What you need"}
        facts={answer.requirements}
      />
      <FactList title="Limits" facts={answer.limits} />
      <FactList title="Frameworks" facts={answer.frameworkNotes} />
      <p className={styles.more}>
        Read more: <LinkList links={answer.docs} />
      </p>
    </div>
  );
}

export default function PlatformChecker(): React.JSX.Element {
  const choices = topLevelChoices();
  const [choiceId, setChoiceId] = useState(choices[0].id);
  const [variantId, setVariantId] = useState("");
  const [deviceId, setDeviceId] = useState("");
  const [frameworkId, setFrameworkId] = useState("");
  const [host, setHost] = useState<Host>("macos");
  const titleId = useId();

  const variants = platformsIn(choiceId);
  const platform = pick(variants, variantId);
  const device = pick(platform.devices, deviceId);
  const frameworks = platform.frameworks.map((id) => ({ id, label: FRAMEWORKS[id] }));
  const framework = pick(frameworks, frameworkId).id;
  const answer = answerFor(platform, device, framework, host);

  return (
    <section className={styles.checker} aria-labelledby={titleId}>
      <p id={titleId} className={styles.title}>
        Can Argent test my app?
      </p>
      <div className={styles.form}>
        <ChoiceRow legend="Platform" options={choices} value={choiceId} onChange={setChoiceId} />
        {variants.length > 1 ? (
          <ChoiceRow
            legend={`${choiceId} platform`}
            options={variants}
            value={platform.id}
            onChange={setVariantId}
          />
        ) : null}
        {platform.devices.length > 1 ? (
          <ChoiceRow
            legend="Device"
            options={platform.devices}
            value={device.id}
            onChange={setDeviceId}
          />
        ) : null}
        <ChoiceRow
          legend="Framework"
          options={frameworks}
          value={framework}
          onChange={setFrameworkId}
        />
        <ChoiceRow legend="Your computer" options={HOSTS} value={host} onChange={setHost} />
      </div>
      <Result answer={answer} title={summary(platform, device, framework, host)} />
    </section>
  );
}
