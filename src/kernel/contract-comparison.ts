import type { PreEditContract, TypeRegression } from "./types.js";

type ContractMember = PreEditContract["members"] extends Map<string, infer M> ? M : never;

/** Compare a single existing export, both at edit time and when settling an earlier regression. */
export function weakenedContract(
    oldData: PreEditContract, newData: PreEditContract,
): Pick<TypeRegression, "oldType" | "newType"> | undefined {
    // Removing a weak member must not mask a different member's
    // loss of type, even when the export's aggregate score improved.
    let newlyUnsafe = newData.hardToxicity > oldData.hardToxicity ||
        (newData.isUntyped && !oldData.isUntyped) || (newData.opaque && !oldData.opaque);
    if (!newlyUnsafe) for (const [name, member] of newData.members) {
        if (!member.outputRisk) continue;
        const before = oldData.members.get(name);
        if ((before || member.opaqueReturn) && member.outputRisk > (before?.outputRisk ?? 0)) {
            newlyUnsafe = true;
            break;
        }
    }
    if (!newlyUnsafe && newData.toxicity <= oldData.toxicity) return;

    // If a discriminant itself changed, fall back to the old field path.
    // Only a branch we can match proves that its optional field is genuinely new.
    const oldFields = new Map<string, ContractMember>();
    const oldBranches = new Set<string>();
    for (const [key, member] of oldData.members) {
        oldFields.set(member.path ?? key, member);
        if (member.branch) oldBranches.add(member.branch);
    }
    const previousMember = (key: string, member: ContractMember): ContractMember | undefined =>
        oldData.members.get(key) ?? (member.branch && oldBranches.has(member.branch) ? undefined : oldFields.get(member.path ?? key));
    let allowedIncrease = 0;
    for (const [key, input] of newData.objectInputs ?? []) {
        const before = oldData.objectInputs?.get(key);
        if (input?.broad && before && (before.nullish & ~input.nullish) === 0) {
            allowedIncrease += Math.max(0, input.toxicity - before.toxicity);
        } else if (input?.optionalAt && before === undefined) {
            const oldArity = oldData.inputArity?.get(input.optionalAt.signature);
            if (oldArity !== undefined && input.optionalAt.position >= oldArity) allowedIncrease += input.toxicity;
        }
    }
    for (const [name, member] of newData.members) {
        if (member.optionalUnknown && !previousMember(name, member)) allowedIncrease += member.optionalUnknown;
    }
    if (newlyUnsafe || newData.toxicity - allowedIncrease > oldData.toxicity) {
        let oldType = oldData.typeStr;
        let newType = newData.typeStr;
        if (oldType === newType) {
            for (const [name, member] of newData.members) {
                const before = previousMember(name, member);
                if (member.toxicity - (before ? 0 : member.optionalUnknown) <= (before?.toxicity ?? 0)
                    && (member.outputRisk ?? 0) <= (before?.outputRisk ?? 0)) continue;
                oldType = `${member.path ?? name}: ${before?.typeStr ?? "(new member)"}`;
                newType = `${member.path ?? name}: ${member.typeStr}`;
                break;
            }
        }
        return { oldType, newType };
    }
    return undefined;
}
