import { Metadata } from "@grpc/grpc-js";
import {
    PAPER_REVIEWS,
    PROJECT_PAPERS,
    PROJECT_PROJECT_PAPERS,
    projectPaperKey,
    REVIEWS,
    ServerProjectPaper,
    ServerUser,
    TokenPair,
    USERS,
} from "./model";
import { User } from "./grpc-gen/user";
import { ServerMethodDefinition } from "@grpc/grpc-js/build/src/make-client";
import {
    PaperDecision,
    Project_Paper,
    ProjectPaperRequest,
    ReviewDecisionMatrix,
    ReviewDecisionMatrix_Pattern,
} from "./grpc-gen/project";
import { Review, ReviewDecision } from "./grpc-gen/review";
import * as cookie from "cookie";
import { FieldMask } from "./grpc-gen/google/protobuf/field_mask";
import { applyFieldMask, WithFieldMask } from "protobuf-fieldmask";
import { Paper } from "./grpc-gen/paper";
import { FetcherInformation } from "./grpc-gen/fetcher";
import { FETCHER_PAPER_AUTHORS, FETCHER_PAPER_TITLE_TEMPLATES } from "./constants";

/**
 * Checks whether a string is empty
 *
 * @param string the string to check against the empty string
 * @return true, if the string is empty or null, otherwise false
 */
export function isEmpty(string: string | null): boolean {
    if (string == null) return true;
    else return string.trim().length == 0;
}

/**
 * @param metadata the request metadata (= header) containing the cookies
 * @return the server user with the given access token or null, if no server user was found
 */
export function getAuthenticated(metadata: Metadata): ServerUser | null {
    const tokenPair = getTokenPair(metadata);
    if (tokenPair === undefined) return null;
    return findFirst(USERS.values(), "accessToken", tokenPair.accessToken);
}

/**
 * Extract access- and refresh-token from the cookies inside of the headers of
 * a gRPC call.
 *
 * @param metadata the request metadata (= header) containing the cookies
 * @return the token pair or undefined if no or invalid tokens were provided
 */
export function getTokenPair(metadata: Metadata): TokenPair | undefined {
    let accessToken = undefined;
    let refreshToken = undefined;

    for (const header of metadata.get("cookie").reverse()) {
        const cookies = cookie.parseCookie(header.toString());
        accessToken ??= cookies["accessToken"];
        refreshToken ??= cookies["refreshToken"];
    }

    accessToken = accessToken?.trim();
    refreshToken = refreshToken?.trim();

    if (
        accessToken === undefined ||
        refreshToken === undefined ||
        accessToken === "" ||
        refreshToken === ""
    )
        return undefined;
    else return { accessToken, refreshToken };
}

/**
 * Converts a user into a server user, so the user information are extended by the password and tokens
 * of the user.
 *
 * @param user the user object to be extended
 * @param password the password of the user
 * @param tokenPair the login tokens, so the authorization and refresh tokens of the user
 * @return the server user created from the user, password and login secret
 */
export function toServerUser(user: User, password: string, tokenPair: TokenPair): ServerUser {
    return {
        ...user,
        ...tokenPair,
        password: password,
    };
}

/**
 * Converts a server user (= user with password and login credentials) to a normal user.
 */
export function toUser(serverUser: ServerUser): User {
    return {
        id: serverUser.id,
        email: serverUser.email,
        firstName: serverUser.firstName,
        lastName: serverUser.lastName,
        role: serverUser.role,
        status: serverUser.status,
    };
}

export function isSnowballRService<TRequest, TResponse>(
    methodDescriptor: ServerMethodDefinition<TRequest, TResponse>,
): boolean {
    return methodDescriptor.path.startsWith("/snowballr.SnowballR/");
}

/**
 * Finds the first object that has a specific key-value pair.
 *
 * @param objects an iterable collection of objects.
 * @param key the key to check in each object.
 * @param value the value to match against.
 * @return the first object that matches the key-value condition, null if nothing was found
 */
export function findFirst<T, K extends keyof T, V extends T[K]>(
    objects: Iterable<T>,
    key: K,
    value: V,
) {
    for (const object of objects) {
        if (object[key] == value) {
            return object;
        }
    }
    return null;
}

/**
 * Generates the next id.
 *
 * @param objs the map of already exist elements with ids
 * @return the next available id
 */
export function getNextId<T extends Map<string, V>, V>(objs: T): string {
    let i = objs.size;
    while (objs.has(i.toString())) {
        i++;
    }
    return i.toString();
}

/**
 * Adds review details to a project paper.
 *
 * @param paper the project paper to extend with review information
 * @return the new project paper with an added 'reviews' array populated from the associated reviews
 */
export function addProjectPaperReviews(paper: ServerProjectPaper): Project_Paper {
    const { id, ...projectPaper } = paper;
    return {
        ...projectPaper,
        reviews: PAPER_REVIEWS.get(id)!.map((reviewId) => REVIEWS.get(reviewId)!),
    };
}

/**
 * Determines the decision of a project paper from its reviews, like the backend does: once the paper has as
 * many reviews as the decision matrix requires, the pattern that matches the review decisions decides it.
 *
 * @param reviews the reviews of the project paper
 * @param decisionMatrix the decision matrix of the project
 * @return `UNREVIEWED` without reviews, the decision of the matching pattern, otherwise `IN_REVIEW`
 */
export function decidePaper(
    reviews: Review[],
    decisionMatrix: ReviewDecisionMatrix | undefined,
): PaperDecision {
    if (reviews.length === 0) return PaperDecision.UNREVIEWED;
    if (decisionMatrix === undefined || reviews.length < decisionMatrix.numberOfReviewers) {
        return PaperDecision.IN_REVIEW;
    }

    const countOf = (decision: ReviewDecision) =>
        reviews.filter((review) => review.decision === decision).length;
    const pattern = decisionMatrix.patterns.find((pattern) =>
        pattern.entries.every((entry) => BigInt(countOf(entry.reviewDecision)) === entry.count),
    );
    return pattern?.decision ?? PaperDecision.IN_REVIEW;
}

/**
 * Checks if any property in an object (including nested objects) is undefined.
 *
 * @param obj the object to check
 * @returns true if any property (or sub-property) is undefined, otherwise false
 */
export function anythingUndefined<T extends object>(obj: T): boolean {
    return Object.values(obj).some((v) => {
        return v == undefined || (typeof v === "object" && anythingUndefined(v));
    });
}

/**
 * Construct a single pattern for the ReviewDecisionMatrix. A pattern applies to
 * a given paper if and only if the exact number of reviews for each category
 * "accepted/declined/maybe" is equivalent with the provided one. If a pattern
 * applies to a paper its decision is directed by the one stored in the pattern.
 *
 * @param countAccepted the required count of accepting reviews for this pattern
 * to apply.
 * @param countDeclined the required count of declining reviews for this pattern
 * to apply.
 * @param countMaybe the required count of maybe reviews for this pattern
 * to apply.
 * @param decision the decision for the paper if this pattern applies.
 * @returns ReviewDecisionMatrix_Pattern
 */
export function makeReviewDecisionMatrixPattern(
    countAccepted: number,
    countDeclined: number,
    countMaybe: number,
    decision: PaperDecision,
): ReviewDecisionMatrix_Pattern {
    return {
        entries: [
            {
                reviewDecision: ReviewDecision.ACCEPTED,
                count: BigInt(countAccepted),
            },
            {
                reviewDecision: ReviewDecision.DECLINED,
                count: BigInt(countDeclined),
            },
            {
                reviewDecision: ReviewDecision.MAYBE,
                count: BigInt(countMaybe),
            },
        ],
        decision,
    };
}

/**
 * Create gRPC headers from a set of authentication tokens to set these tokens
 * as cookies in the client. Other calls will check for their existence when
 * a requests comes in.
 *
 * Send these headers to the client like this:
 * ```
 * call.sendMetadata(makeResponseAuthMetadata(tokenPair));
 * ```
 * Using the response trailer WILL NOT WORK.
 */
export function makeResponseAuthMetadata(tokenPair: TokenPair): Metadata {
    const meta = new Metadata();
    // set-cookie should probably also have 'secure', 'max-age' or 'expires'
    // properties. For testing purposes 'secure' may be inconvenient.
    meta.add("set-cookie", `accessToken=${tokenPair.accessToken}; HttpOnly`);
    meta.add("set-cookie", `refreshToken=${tokenPair.refreshToken}; HttpOnly`);
    return meta;
}

interface PaperInProjectResult {
    projectId: string;
    projectPaper: Project_Paper;
    projectPapers: Project_Paper[];
}

/**
 * Searches for the project paper with the given project id and paper id, and the papers of its project.
 *
 * @param request the project id and the paper id of the project paper
 * @returns PaperInProjectResult
 */
export function getProjectPaperData({
    projectId,
    paperId,
}: ProjectPaperRequest): PaperInProjectResult | undefined {
    const serverProjectPaper = PROJECT_PAPERS.get(projectPaperKey(projectId, paperId));
    if (!serverProjectPaper) return undefined;

    const projectPapers = PROJECT_PROJECT_PAPERS.get(projectId)!
        .map((ppp) => PROJECT_PAPERS.get(ppp)!)
        .map(addProjectPaperReviews);
    return { projectId, projectPaper: addProjectPaperReviews(serverProjectPaper), projectPapers };
}

/**
 * Convert a string from snake_case-style to camelCase-style.
 */
function snakeToCamelCase(s: string): string {
    return s.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
}

/**
 * Applies a FieldMask object to a given object and build a partial object.
 *
 * Optionally, remove a prefix from the field names.
 *
 * @param obj - The object for which the field mask should be applied.
 * @param mask - The field mask containing the paths to update.
 * @param prefix - An optional string prepended to each field path and should be deleted.
 */
export function generateUpdateObject<T>(
    obj: T,
    mask?: FieldMask,
    prefix?: string,
): WithFieldMask<T> {
    const prefixToDelete = prefix ? `${prefix}.` : "";

    const parsedFieldMask =
        mask?.paths
            .filter((p) => p.startsWith(prefixToDelete))
            .map((p) => p.slice(prefixToDelete.length))
            // filter(Boolean) is needed to remove empty strings after the split, e.g. "foo.bar."
            // becomes ["foo", "bar"] instead of ["foo", "bar", ""]
            .map((path) => path.split(".").filter(Boolean).map(snakeToCamelCase).join(".")) ?? [];

    const updatedObject = mask == null ? obj : applyFieldMask(obj, parsedFieldMask);
    if ("id" in updatedObject) {
        delete updatedObject["id"];
    }

    return updatedObject;
}

/**
 * Checks whether a paper matches a search query. The query is matched case-insensitively against
 * the title, abstract, publication name, publisher, publication type, the names of the authors and
 * the external ids of the paper.
 *
 * @param paper the paper to match against the query
 * @param query the search query
 * @return true, if the paper matches the query, otherwise false
 */
export function paperMatchesQuery(paper: Paper, query: string): boolean {
    const searchTerm = query.trim().toLowerCase();
    return [
        paper.title,
        paper.abstrakt,
        paper.publicationName,
        paper.publisher,
        paper.publicationType,
        ...paper.authors.map((author) => `${author.firstName} ${author.lastName}`),
        ...paper.externalIds.map((externalId) => externalId.value),
    ].some((attribute) => attribute.toLowerCase().includes(searchTerm));
}

/**
 * Collects the ids of all papers that are already added to the given project.
 *
 * @param projectId the id of the project
 * @return the set of ids of the papers of the project
 */
export function getPaperIdsOfProject(projectId: string): Set<string> {
    return new Set(
        (PROJECT_PROJECT_PAPERS.get(projectId) ?? [])
            .map((projectPaperId) => PROJECT_PAPERS.get(projectPaperId)?.paper?.id)
            .filter((paperId) => paperId !== undefined),
    );
}

/**
 * Generates papers that are "found" by the given fetcher, but do not exist in the local database.
 * As required by the API contract, these papers have an empty `id`, so the client is able to
 * create them before adding them to a project.
 *
 * The generated papers only depend on the query and the fetcher, so searching twice for the same
 * query yields the same results.
 *
 * @param query the search query the papers are generated for
 * @param fetcher the fetcher the papers are pretended to be found by
 * @return the list of generated papers
 */
export function generateFetcherPapers(query: string, fetcher: FetcherInformation): Paper[] {
    return FETCHER_PAPER_TITLE_TEMPLATES.map((template, index) => ({
        // papers that are not part of the local database have no id
        id: "",
        title: template.replace("$QUERY", query.trim()),
        abstrakt: `This paper was found by the ${fetcher.name} fetcher searching for "${query.trim()}". It does not exist in the local database yet.`,
        year: 2020 + (index % 5),
        publisher: fetcher.name,
        publicationName: `Proceedings of ${fetcher.name}`,
        publicationType: "Conference Paper",
        hasPdf: index % 2 == 0,
        authors: [
            FETCHER_PAPER_AUTHORS[index % FETCHER_PAPER_AUTHORS.length],
            FETCHER_PAPER_AUTHORS[(index + 1) % FETCHER_PAPER_AUTHORS.length],
        ],
        backwardReferencedIds: [],
        fetcherMetadata: { fetcherId: fetcher.id },
        externalIds: [
            {
                type: "doi",
                displayType: "DOI",
                value: `10.9999/${fetcher.id}.${index}`,
            },
        ],
    }));
}
