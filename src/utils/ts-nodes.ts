import type ts from "typescript";

/** The name of a node, for the kinds that have one. In TypeScript's tree a `name` is always another node. */
export const nameOf = (node: ts.Node & { readonly name?: ts.Node }): ts.Node | undefined => node.name;
