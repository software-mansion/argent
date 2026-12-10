import React from "react";
import Link from "@docusaurus/Link";
import Heading from "@theme/Heading";
import Layout from "@theme/Layout";

import styles from "./page.module.css";

const DIRECTIONS = [
  { to: "/cli-playground-a", label: "A: Try a command" },
  { to: "/cli-playground-b", label: "B: Argent and a bare agent" },
  { to: "/cli-playground-c", label: "C: Session timeline" },
];

type PlaygroundPageProps = {
  current: string;
  title: string;
  intro: string;
  children: React.ReactNode;
};

export default function PlaygroundPage({
  current,
  title,
  intro,
  children,
}: PlaygroundPageProps): React.ReactElement {
  return (
    <Layout title={title} description={intro} noFooter>
      <main className={styles.page}>
        <nav className={styles.directions} aria-label="Directions">
          {DIRECTIONS.map((direction) => (
            <Link
              key={direction.to}
              to={direction.to}
              className={styles.direction}
              aria-current={direction.to === current ? "page" : undefined}>
              {direction.label}
            </Link>
          ))}
        </nav>
        <Heading as="h1">{title}</Heading>
        <p className={styles.intro}>{intro}</p>
        {children}
      </main>
    </Layout>
  );
}
