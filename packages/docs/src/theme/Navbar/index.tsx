import React from "react";
import OriginalNavbar from "@theme-original/Navbar";

type NavbarProps = { useLandingLogoDualVariant: boolean };

const Navbar = OriginalNavbar as unknown as React.ComponentType<NavbarProps>;

/*
 * On the root page the shared theme (@swmansion/t-rex-ui) draws a hero logo,
 * which this site does not configure. The flag keeps the navbar logo there.
 */
export default function NavbarWrapper(): React.JSX.Element {
  return <Navbar useLandingLogoDualVariant />;
}
