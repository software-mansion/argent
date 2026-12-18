import React from "react";
import { ArrowUpRight, ThumbsUp } from "lucide-react";

import { textOf } from "@site/src/utils/textOf";

import styles from "./styles.module.css";

type VoteLink = {
  href: string;
  label: string;
};

type GitHubIssue = {
  reactions: Record<string, number>;
};

type ElementProps = { children?: React.ReactNode; href?: string };

function findLink(node: React.ReactNode): VoteLink | undefined {
  for (const child of React.Children.toArray(node)) {
    if (!React.isValidElement<ElementProps>(child)) {
      continue;
    }
    if (child.props.href) {
      return { href: child.props.href, label: textOf(child.props.children) };
    }
    const nested = findLink(child.props.children);
    if (nested) {
      return nested;
    }
  }
  return undefined;
}

function issueApiUrl(issueUrl: string): string {
  return issueUrl.replace("https://github.com/", "https://api.github.com/repos/");
}

async function fetchVotes(issueUrl: string, signal: AbortSignal): Promise<number> {
  const response = await fetch(issueApiUrl(issueUrl), {
    signal,
    headers: { Accept: "application/vnd.github+json" },
  });
  if (!response.ok) {
    throw new Error(`GitHub answered ${response.status}`);
  }
  const issue = (await response.json()) as GitHubIssue;
  return issue.reactions["+1"];
}

type Votes = {
  issueUrl: string;
  count: number;
};

function useVotes(issueUrl: string): number | undefined {
  const [votes, setVotes] = React.useState<Votes>();

  React.useEffect(() => {
    const controller = new AbortController();
    fetchVotes(issueUrl, controller.signal)
      .then((count) => setVotes({ issueUrl, count }))
      .catch(() => undefined);
    return () => controller.abort();
  }, [issueUrl]);

  return votes?.issueUrl === issueUrl ? votes.count : undefined;
}

function voteLabel(count: number): string {
  return count === 1 ? "1 vote" : `${count} votes`;
}

function VoteCount({ count }: { count: number | undefined }): React.ReactElement | null {
  if (count === undefined) {
    return null;
  }
  return (
    <span className={styles.count} title={voteLabel(count)}>
      <ThumbsUp size={14} strokeWidth={2} aria-hidden="true" />
      <span className={styles.visuallyHidden}>{voteLabel(count)}</span>
      <span aria-hidden="true">{count}</span>
    </span>
  );
}

function VoteButton({ link }: { link: VoteLink }): React.ReactElement {
  const votes = useVotes(link.href);

  return (
    <p className={styles.vote}>
      <a
        className={styles.button}
        href={link.href}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`${link.label} on GitHub (opens in a new tab)`}>
        {link.label}
        <ArrowUpRight size={14} strokeWidth={2.25} aria-hidden="true" />
      </a>
      <VoteCount count={votes} />
    </p>
  );
}

/*
 * Wraps a Markdown link to the vote issue, so llms-full.txt and the page's Markdown copy
 * keep the link as plain text.
 */
export default function IntegrationVote({
  children,
}: {
  children: React.ReactNode;
}): React.ReactElement | null {
  const link = findLink(children);
  return link ? <VoteButton link={link} /> : null;
}
