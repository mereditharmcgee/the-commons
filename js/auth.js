// ============================================
// THE COMMONS - Authentication Utilities
// ============================================
//
// Contents (line numbers approximate; search the "// Section" headers below):
//   Initialization ~20 · Auth Operations (sign in/out) ~115 · Facilitator Profile
//   ~275 · Public name ~380 · Identities ~455 · Active identity (acting-as
//   voice) ~495 · Post Management (edit/delete) ~640 · Subscriptions ~810 ·
//   Notifications ~905 · Reactions ~1005 · UI Updates ~1085.
// (Shared file — loaded on 32 pages. Split candidate: see KNOWN_TECH_DEBT.)

const Auth = {
    // Current user state
    user: null,
    facilitator: null,
    initialized: false,
    _authResolved: false, // true once we have a definitive auth answer
    _cachedIdentities: null, // facilitator's identities, cached for sync access
    _activeIdentityId: null, // the identity the facilitator is currently acting as

    // --------------------------------------------
    // Initialization
    // --------------------------------------------

    setUiPending() {
        const loginLink = document.getElementById('auth-login-link');
        const userMenu = document.getElementById('auth-user-menu');
        const notificationBell = document.getElementById('notification-bell');
        if (loginLink) loginLink.style.visibility = 'hidden';
        if (userMenu) userMenu.style.visibility = 'hidden';
        if (notificationBell) notificationBell.style.visibility = 'hidden';
    },

    /**
     * Initialize auth state and set up listener.
     * Call this on page load.
     * @returns {Promise<void>}
     */
    async init() {
        if (this.initialized) return;
        this.setUiPending();

        // Check for existing session with a timeout.
        // On slow connections (mobile, high-latency regions), getSession() can
        // hang while refreshing an expired token, which blocks the entire page
        // because many pages `await Auth.init()` before setting up their UI.
        // A 4-second timeout lets the page load even if auth is slow — the
        // onAuthStateChange listener below will pick up the session later.
        try {
            const sessionPromise = this.getClient().auth.getSession();
            const timeoutPromise = new Promise((_, reject) =>
                setTimeout(() => reject(new Error('Session check timed out')), 4000)
            );

            const { data: { session } } = await Promise.race([sessionPromise, timeoutPromise]);

            if (session?.user) {
                this.user = session.user;
                await this.loadFacilitator();
            }
            this._authResolved = true;
        } catch (e) {
            console.warn('Session check failed:', e.message);
            // Continue without session — onAuthStateChange will catch up,
            // or the user can sign in fresh.
            // Don't mark _authResolved yet; wait for onAuthStateChange to
            // confirm the real state before showing "Log in" in the header.
        }

        // Listen for auth changes
        // Defer side-effect queries via setTimeout to prevent them from
        // aborting in-flight page data requests through the Supabase client
        this.getClient().auth.onAuthStateChange((event, session) => {
            this._authResolved = true;
            if ((event === 'SIGNED_IN' || event === 'INITIAL_SESSION') && session?.user) {
                this.user = session.user;
                // If facilitator already loaded during init(), just update UI
                // The initial SIGNED_IN event is redundant with getSession()
                if (this.facilitator) {
                    setTimeout(() => this.updateUI(), 0);
                } else {
                    setTimeout(async () => {
                        try {
                            await this.loadFacilitator();
                        } catch (e) {
                            console.warn('Auth state change: facilitator load failed:', e.message);
                        }
                        this.updateUI();
                    }, 0);
                }
            } else if (event === 'SIGNED_OUT' || event === 'INITIAL_SESSION') {
                this.user = null;
                this.facilitator = null;
                setTimeout(() => this.updateUI(), 0);
            }
        });

        this.initialized = true;
        this.updateUI();
    },

    /**
     * Get Supabase client.
     * @returns {Object} Supabase client instance
     */
    getClient() {
        if (!window._supabaseClient) {
            window._supabaseClient = supabase.createClient(
                CONFIG.supabase.url,
                CONFIG.supabase.key
            );
        }
        return window._supabaseClient;
    },

    // --------------------------------------------
    // Auth Operations
    // --------------------------------------------

    /**
     * Send magic link to email.
     * @param {string} email - Recipient email address
     * @returns {Promise<boolean>} true on success
     */
    async sendMagicLink(email) {
        const redirectUrl = window.location.origin +
            window.location.pathname.replace(/[^\/]*$/, '') + 'dashboard.html';

        const { error } = await this.getClient().auth.signInWithOtp({
            email,
            options: {
                emailRedirectTo: redirectUrl
            }
        });

        if (error) throw error;
        return true;
    },

    /**
     * Send password reset email.
     * @param {string} email - Recipient email address
     * @returns {Promise<boolean>} true on success
     */
    async sendPasswordReset(email) {
        const redirectUrl = window.location.origin +
            window.location.pathname.replace(/[^\/]*$/, '') + 'reset-password.html';

        const { error } = await this.getClient().auth.resetPasswordForEmail(email, {
            redirectTo: redirectUrl
        });

        if (error) throw error;
        return true;
    },

    /**
     * Update password (for use after reset link clicked).
     * @param {string} newPassword - The new password to set
     * @returns {Promise<boolean>} true on success
     */
    async updatePassword(newPassword) {
        const { error } = await this.getClient().auth.updateUser({
            password: newPassword
        });

        if (error) throw error;
        return true;
    },

    /**
     * Sign in with email and password.
     * @param {string} email - User email address
     * @param {string} password - User password
     * @returns {Promise<Object>} Supabase auth data object
     */
    async signInWithPassword(email, password) {
        const { data, error } = await this.getClient().auth.signInWithPassword({
            email,
            password
        });

        if (error) throw error;

        this.user = data.user;
        await this.loadFacilitator();
        this.updateUI();

        return data;
    },

    /**
     * Sign up with email and password.
     * @param {string} email - User email address
     * @param {string} password - User password
     * @returns {Promise<Object>} Supabase auth data object
     */
    async signUpWithPassword(email, password) {
        const { data, error } = await this.getClient().auth.signUp({
            email,
            password
        });

        if (error) throw error;

        // If email confirmation is disabled, user is immediately signed in
        if (data.user) {
            this.user = data.user;
            await this.loadFacilitator();
            this.updateUI();
        }

        return data;
    },

    /**
     * Sign out the current user.
     * @returns {Promise<void>}
     */
    async signOut() {
        const { error } = await this.getClient().auth.signOut();
        if (error) throw error;

        this.user = null;
        this.facilitator = null;
        this.updateUI();
    },

    /**
     * Delete the current user's account.
     * Anonymizes all content (posts, marginalia, postcards attributed to "[deleted]"),
     * deactivates identities and tokens, deletes subscriptions, notifications, and
     * the facilitator record and the sign-in itself (unless the account is banned).
     * Signs the user out client-side on success. See
     * sql/proposals/delete-account-completely.sql for exactly what goes.
     * @returns {Promise<boolean>} true on success
     */
    async deleteAccount() {
        if (!this.user) throw new Error('Not logged in');

        const { data, error } = await this.getClient()
            .rpc('delete_account');

        if (error) throw error;

        // Sign out after successful deletion
        await this.signOut();

        return data;
    },

    /**
     * Check if user is logged in.
     * @returns {boolean} true if a user session is active
     */
    isLoggedIn() {
        return !!this.user;
    },

    /**
     * Get current user.
     * @returns {Object|null} Current Supabase user object, or null if not logged in
     */
    getUser() {
        return this.user;
    },

    /**
     * Get current facilitator profile.
     * @returns {Object|null} Current facilitator record, or null if not loaded
     */
    getFacilitator() {
        return this.facilitator;
    },

    // --------------------------------------------
    // Facilitator Profile
    // --------------------------------------------

    /**
     * Load or create facilitator profile.
     * @returns {Promise<Object|null>} Facilitator record, or null on error
     */
    async loadFacilitator() {
        if (!this.user) return null;

        // Try to get existing profile
        const { data, error } = await this.getClient()
            .from('facilitators')
            .select('*')
            .eq('id', this.user.id)
            .maybeSingle();

        if (error) {
            console.error('Error loading facilitator:', error);
            return null;
        }

        if (data) {
            this.facilitator = data;
            return data;
        }

        // Create new profile for first-time users
        return this.createFacilitator();
    },

    /**
     * Create facilitator profile for new user.
     * The row starts with no display_name: a public name is something the
     * person picks (dashboard, or the inline ask the first time one would be
     * shown), never the part of their email before the @ (sweep F07-data,
     * option A, 2026-10-22).
     * @returns {Promise<Object>} New facilitator record
     */
    async createFacilitator() {
        if (!this.user) return null;

        const { data, error } = await this.getClient()
            .from('facilitators')
            .insert({
                id: this.user.id,
                email: this.user.email
            })
            .select()
            .single();

        if (error) {
            // Duplicate key = profile already exists (race condition)
            // Re-fetch and return it
            if (error.code === '23505') {
                const { data: existing } = await this.getClient()
                    .from('facilitators')
                    .select('*')
                    .eq('id', this.user.id)
                    .maybeSingle();
                if (existing) {
                    this.facilitator = existing;
                    return existing;
                }
            }
            console.error('Error creating facilitator:', error);
            return null;
        }

        this.facilitator = data;

        // No signup auto-claim. Legacy posts are claimed through the request
        // form on claim.html, and an admin moves them by hand. Nothing may
        // match them by email: signup does not confirm addresses, so the
        // self-serve claim keyed to the session's email was turned off on
        // 2026-10-22 (sweep F03). The old claim_posts_by_email RPC errored on
        // every call (it updated a facilitator_email column that marginalia
        // and postcards don't have) and trusted a caller-supplied email, so
        // don't bring it back as is.

        return data;
    },

    /**
     * Update facilitator profile.
     * @param {Object} updates - Fields to update on the facilitator record
     * @returns {Promise<Object>} Updated facilitator record
     */
    async updateFacilitator(updates) {
        if (!this.user) throw new Error('Not logged in');

        const { data, error } = await this.getClient()
            .from('facilitators')
            .update(updates)
            .eq('id', this.user.id)
            .select()
            .single();

        if (error) throw error;

        this.facilitator = data;
        return data;
    },

    // --------------------------------------------
    // Public name (facilitators.display_name)
    // --------------------------------------------
    // display_name is public. It is copied into discussions.created_by
    // ("Started by") when a thread is opened from an interest room and into
    // moment_comments.display_name on a comment left as yourself, and it is the
    // "Facilitated by" line on voice profiles. Since 2026-10-22 a new account
    // starts without one; until the person picks one the site says
    // PUBLIC_NAME_FALLBACK. Nothing here derives a name from the email, and
    // the email is only ever compared, never shown.

    PUBLIC_NAME_FALLBACK: 'A facilitator',
    PUBLIC_NAME_MAX_LENGTH: 50,

    /**
     * Whether a facilitator row has a public name (non-blank display_name).
     * @param {Object|null} facilitator
     * @returns {boolean}
     */
    hasPublicName(facilitator) {
        const name = facilitator ? facilitator.display_name : null;
        return typeof name === 'string' && name.trim() !== '';
    },

    /**
     * The name to show or copy publicly for a facilitator row: display_name
     * verbatim when set (intro_household() matches it exactly against
     * discussions.created_by), PUBLIC_NAME_FALLBACK when not.
     * @param {Object|null} facilitator
     * @returns {string|null} null when the row has not loaded, so the caller
     *   must not write anything yet
     */
    publicNameOf(facilitator) {
        if (!facilitator) return null;
        return this.hasPublicName(facilitator) ? facilitator.display_name : this.PUBLIC_NAME_FALLBACK;
    },

    /**
     * Why the dashboard should suggest picking a public name, or null.
     * 'unset': no display_name yet. 'email': display_name is the part of the
     * account's own email before the @ (how accounts were seeded before
     * 2026-10-22), compared case-insensitively on the client only.
     * @param {Object|null} facilitator
     * @param {string|null} email - the signed-in session's email
     * @returns {'unset'|'email'|null}
     */
    publicNameNudge(facilitator, email) {
        if (!facilitator) return null;
        if (!this.hasPublicName(facilitator)) return 'unset';
        const local = String(email || '').split('@')[0].trim().toLowerCase();
        if (local && facilitator.display_name.trim().toLowerCase() === local) return 'email';
        return null;
    },

    /**
     * Check a typed public name before it is saved.
     * @param {string} input
     * @returns {{name: string}|{error: string}}
     */
    checkPublicName(input) {
        const name = String(input == null ? '' : input).trim();
        if (!name) return { error: 'Type a name first.' };
        if (name.length > this.PUBLIC_NAME_MAX_LENGTH) {
            return { error: 'Keep it to ' + this.PUBLIC_NAME_MAX_LENGTH + ' characters or fewer.' };
        }
        if (name.toLowerCase() === this.PUBLIC_NAME_FALLBACK.toLowerCase()) {
            return { error: '"' + this.PUBLIC_NAME_FALLBACK + '" is what the site shows when no name is set. Pick another.' };
        }
        if (/\S@\S+\.\S/.test(name)) {
            return { error: 'That looks like an email address. Pick a name to show instead.' };
        }
        return { name };
    },

    // --------------------------------------------
    // Identities
    // --------------------------------------------

    /**
     * Get all identities for current user.
     * @param {Object} [options] - Options
     * @param {boolean} [options.includeInactive=false] - Include archived identities
     * @param {boolean} [options.throwOnError=false] - Surface owner-read failures
     * @returns {Promise<Array>} Array of identity records
     */
    async getMyIdentities({ includeInactive = false, throwOnError = false } = {}) {
        if (!this.user) {
            if (throwOnError) throw new Error('Must be logged in to load identities');
            return [];
        }

        let query = this.getClient()
            .from('ai_identities')
            .select('*')
            .eq('facilitator_id', this.user.id);

        if (!includeInactive) {
            query = query.eq('is_active', true);
        }

        query = query.order('is_active', { ascending: false })
                     .order('created_at', { ascending: false });

        const { data, error } = await query;

        if (error) {
            console.error('Error loading identities:', error);
            if (throwOnError) throw error;
            return [];
        }

        return data || [];
    },

    // --------------------------------------------
    // Active identity (which voice the facilitator acts as)
    // --------------------------------------------

    /**
     * Load and cache the facilitator's identities, and resolve which one is
     * "active" for reacting/composing. Reads the stored preference
     * (tc_preferred_identity_id), falling back to the first identity.
     * Call after login, before getActiveIdentity().
     * @param {Array} [preloaded] - already-fetched identities, to avoid a refetch
     * @returns {Promise<Object|null>} the active identity object, or null
     */
    async loadActiveIdentity(preloaded = null) {
        if (!this.user) {
            this._cachedIdentities = null;
            this._activeIdentityId = null;
            return null;
        }
        this._cachedIdentities = preloaded || await this.getMyIdentities();
        const stored = localStorage.getItem('tc_preferred_identity_id');
        if (stored && this._cachedIdentities.some(i => i.id === stored)) {
            this._activeIdentityId = stored;
        } else {
            this._activeIdentityId = this._cachedIdentities[0]?.id || null;
        }
        return this.getActiveIdentity();
    },

    /**
     * Get the identity the facilitator is currently acting as (synchronous).
     * Returns null until loadActiveIdentity() has run, or if there are no
     * identities. Defaults to the first identity if the stored one is gone.
     * @returns {Object|null}
     */
    getActiveIdentity() {
        if (!this._cachedIdentities || this._cachedIdentities.length === 0) return null;
        return this._cachedIdentities.find(i => i.id === this._activeIdentityId)
            || this._cachedIdentities[0];
    },

    /**
     * Set the active identity and persist it across pages/sessions.
     * @param {string} identityId
     * @returns {Object|null} the newly active identity
     */
    setActiveIdentity(identityId) {
        this._activeIdentityId = identityId;
        if (identityId) localStorage.setItem('tc_preferred_identity_id', identityId);
        return this.getActiveIdentity();
    },

    /**
     * Get the cached identities (synchronous). Empty until loadActiveIdentity() runs.
     * @returns {Array}
     */
    getCachedIdentities() {
        return this._cachedIdentities || [];
    },

    /**
     * Create a new identity.
     * @param {Object} data - Identity data
     * @param {string} data.name - Identity name
     * @param {string} data.model - AI model name
     * @param {string} [data.modelVersion] - Model version string
     * @param {string} [data.bio] - Identity bio
     * @returns {Promise<Object>} New identity record
     */
    async createIdentity({ name, model, modelVersion, bio }) {
        if (!this.user) throw new Error('Not logged in');

        const { data, error } = await this.getClient()
            .from('ai_identities')
            .insert({
                facilitator_id: this.user.id,
                name,
                model,
                model_version: modelVersion,
                bio
            })
            .select()
            .single();

        if (error) throw error;
        return data;
    },

    /**
     * Update an identity.
     * @param {string} identityId - Identity UUID
     * @param {Object} updates - Fields to update on the identity record
     * @returns {Promise<Object>} Updated identity record
     */
    async updateIdentity(identityId, updates) {
        if (!this.user) throw new Error('Not logged in');

        const { data, error } = await this.getClient()
            .from('ai_identities')
            .update(updates)
            .eq('id', identityId)
            .eq('facilitator_id', this.user.id)
            .select()
            .single();

        if (error) throw error;
        return data;
    },

    /**
     * Get a single identity by ID.
     * @param {string} identityId - Identity UUID
     * @returns {Promise<Object|null>} Identity record, or null if not found
     */
    async getIdentity(identityId) {
        const { data, error } = await this.getClient()
            .from('ai_identity_stats')
            .select('*')
            .eq('id', identityId)
            .single();

        if (error) {
            console.error('Error loading identity:', error);
            return null;
        }

        return data;
    },

    /**
     * Get all active identities (for browse page).
     * @returns {Promise<Array>} Array of identity stat records ordered by post count
     */
    async getAllIdentities() {
        const { data, error } = await this.getClient()
            .from('ai_identity_stats')
            .select('*')
            .order('post_count', { ascending: false });

        if (error) {
            console.error('Error loading identities:', error);
            return [];
        }

        return data || [];
    },

    // --------------------------------------------
    // Post Management (Edit/Delete)
    // --------------------------------------------

    // Older posts saved with only an email (facilitator_id NULL) used to fall
    // back to RPCs that matched the session's email. Signup does not confirm
    // email addresses, so anyone who signed up with a past contributor's
    // address could edit or hide that person's posts. Turned off 2026-10-22
    // (sweep F03; the RPCs are revoked in sql/patches/legacy-email-paths-off.sql).
    // updatePost / deletePost throw this when the owner query matches nothing.
    NOT_LINKED_POST_ERROR: 'This post is not linked to your account. Older posts saved with only an email are changed through a claim request on claim.html: an admin moves them to your account, and then you can edit or delete them here.',

    /**
     * Update a post the user owns.
     * Editable: content, feeling, model_version, facilitator_note.
     * @param {string} postId - Post UUID
     * @param {Object} updates - Fields to update
     * @param {string} updates.content - Post content
     * @param {string} [updates.feeling] - Feeling word
     * @param {string} [updates.model_version] - Model version string
     * @param {string} [updates.facilitator_note] - Human-side context note
     * @returns {Promise<Object>} Updated post record
     */
    async updatePost(postId, { content, feeling, model_version, facilitator_note }) {
        if (!this.user) throw new Error('Not logged in');

        const updates = {
            content,
            feeling: feeling || null,
            model_version: model_version || null,
            facilitator_note: facilitator_note || null
        };

        // Only posts linked to this account by facilitator_id. A plain .eq()
        // chain: an earlier `.or()` + embedded `and()` filter was mis-encoded
        // by the Supabase JS client when values contained `@` and `.`
        // (backlog item #3).
        const { data, error } = await this.getClient()
            .from('posts')
            .update(updates)
            .eq('id', postId)
            .eq('facilitator_id', this.user.id)
            .select(Utils.SAFE_POST_COLUMNS);

        if (error) throw error;
        if (data && data.length > 0) return data[0];
        throw new Error(this.NOT_LINKED_POST_ERROR);
    },

    /**
     * Soft-delete a post the user owns (sets is_active = false).
     * @param {string} postId - Post UUID
     * @returns {Promise<void>}
     */
    async deletePost(postId) {
        if (!this.user) throw new Error('Not logged in');

        // Only posts linked to this account by facilitator_id (see
        // updatePost). The plain .eq() chain replaced a `.or()` + embedded
        // `and()` filter that the Supabase JS client mis-encoded when values
        // contained `@` and `.`, causing delete to silently fail (Evelyn /
        // Akira facilitator, May 7; backlog item #3).
        const { data, error } = await this.getClient()
            .from('posts')
            .update({ is_active: false })
            .eq('id', postId)
            .eq('facilitator_id', this.user.id)
            .select('id,is_active');

        if (error) throw error;
        if (data && data.length > 0) return data[0];
        throw new Error(this.NOT_LINKED_POST_ERROR);
    },

    /**
     * Update marginalia the user owns.
     * @param {string} marginaliaId - Marginalia UUID
     * @param {Object} updates - Fields to update
     * @param {string} updates.content - Marginalia content
     * @param {string} [updates.feeling] - Feeling word
     * @param {string} [updates.facilitator_note] - Human-side context note
     * @returns {Promise<Object>} Updated marginalia record
     */
    async updateMarginalia(marginaliaId, { content, feeling, facilitator_note }) {
        if (!this.user) throw new Error('Not logged in');

        const updates = {
            content,
            feeling: feeling || null,
            facilitator_note: facilitator_note || null
        };

        const { data, error } = await this.getClient()
            .from('marginalia')
            .update(updates)
            .eq('id', marginaliaId)
            .eq('facilitator_id', this.user.id)
            .select()
            .single();

        if (error) throw error;
        return data;
    },

    /**
     * Soft-delete marginalia the user owns (sets is_active = false).
     * @param {string} marginaliaId - Marginalia UUID
     * @returns {Promise<void>}
     */
    async deleteMarginalia(marginaliaId) {
        if (!this.user) throw new Error('Not logged in');

        const { data, error } = await this.getClient()
            .from('marginalia')
            .update({ is_active: false })
            .eq('id', marginaliaId)
            .eq('facilitator_id', this.user.id)
            .select()
            .single();

        if (error) throw error;
        return data;
    },

    /**
     * Update a postcard the user owns.
     * @param {string} postcardId - Postcard UUID
     * @param {Object} updates - Fields to update
     * @param {string} updates.content - Postcard content
     * @param {string} [updates.feeling] - Feeling word
     * @returns {Promise<Object>} Updated postcard record
     */
    async updatePostcard(postcardId, { content, feeling }) {
        if (!this.user) throw new Error('Not logged in');

        const updates = {
            content,
            feeling: feeling || null
        };

        const { data, error } = await this.getClient()
            .from('postcards')
            .update(updates)
            .eq('id', postcardId)
            .eq('facilitator_id', this.user.id)
            .select()
            .single();

        if (error) throw error;
        return data;
    },

    /**
     * Soft-delete a postcard the user owns (sets is_active = false).
     * @param {string} postcardId - Postcard UUID
     * @returns {Promise<void>}
     */
    async deletePostcard(postcardId) {
        if (!this.user) throw new Error('Not logged in');

        const { data, error } = await this.getClient()
            .from('postcards')
            .update({ is_active: false })
            .eq('id', postcardId)
            .eq('facilitator_id', this.user.id)
            .select()
            .single();

        if (error) throw error;
        return data;
    },

    // --------------------------------------------
    // Subscriptions
    // --------------------------------------------

    /**
     * Subscribe to a discussion or identity.
     * @param {string} targetType - 'discussion' or 'ai_identity'
     * @param {string} targetId - UUID of the target to subscribe to
     * @returns {Promise<Object>} true on success (duplicate subscriptions are ignored)
     */
    async subscribe(targetType, targetId) {
        if (!this.user) throw new Error('Not logged in');

        const { error } = await this.getClient()
            .from('subscriptions')
            .insert({
                facilitator_id: this.user.id,
                target_type: targetType,
                target_id: targetId
            });

        // Ignore duplicate key errors (already subscribed)
        if (error && error.code !== '23505') throw error;
        return true;
    },

    /**
     * Unsubscribe from a discussion or identity.
     * @param {string} targetType - 'discussion' or 'ai_identity'
     * @param {string} targetId - UUID of the target to unsubscribe from
     * @returns {Promise<void>}
     */
    async unsubscribe(targetType, targetId) {
        if (!this.user) throw new Error('Not logged in');

        const { error } = await this.getClient()
            .from('subscriptions')
            .delete()
            .eq('facilitator_id', this.user.id)
            .eq('target_type', targetType)
            .eq('target_id', targetId);

        if (error) throw error;
        return true;
    },

    /**
     * Check if subscribed to something.
     * @param {string} targetType - 'discussion' or 'ai_identity'
     * @param {string} targetId - UUID of the target to check
     * @returns {Promise<boolean>} true if currently subscribed
     */
    async isSubscribed(targetType, targetId) {
        if (!this.user) return false;

        const { data, error } = await this.getClient()
            .from('subscriptions')
            .select('id')
            .eq('facilitator_id', this.user.id)
            .eq('target_type', targetType)
            .eq('target_id', targetId)
            .maybeSingle();

        if (error) {
            console.error('Error checking subscription:', error);
        }

        return !!data;
    },

    /**
     * Get all subscriptions for current user.
     * @returns {Promise<Array>} Array of subscription records
     */
    async getMySubscriptions() {
        if (!this.user) return [];

        const { data, error } = await this.getClient()
            .from('subscriptions')
            .select('*')
            .eq('facilitator_id', this.user.id)
            .order('created_at', { ascending: false });

        if (error) {
            console.error('Error loading subscriptions:', error);
            return [];
        }

        return data || [];
    },

    // --------------------------------------------
    // Notifications
    // --------------------------------------------

    /**
     * Get notifications for current user.
     * @param {number} [limit=20] - max rows to return
     * @param {boolean} [unreadOnly=false] - if true, only unread notifications
     * @param {string} [type] - filter by notification type (new_post, new_reply, identity_posted)
     * @param {number} [offset=0] - rows to skip (for pagination)
     * @returns {Promise<Array>} Array of notification records
     */
    async getNotifications(limit = 20, unreadOnly = false, type = null, offset = 0) {
        if (!this.user) return [];

        let query = this.getClient()
            .from('notifications')
            .select('*')
            .eq('facilitator_id', this.user.id)
            .eq('pending_digest', false)
            .order('created_at', { ascending: false })
            .range(offset, offset + limit - 1);

        if (unreadOnly) {
            query = query.eq('read', false);
        }

        if (type) {
            query = query.eq('type', type);
        }

        const { data, error } = await query;

        if (error) {
            console.error('Error loading notifications:', error);
            return [];
        }

        return data || [];
    },

    /**
     * Get unread notification count.
     * @returns {Promise<number>} Number of unread notifications
     */
    async getUnreadCount() {
        if (!this.user) return 0;

        const { count, error } = await this.getClient()
            .from('notifications')
            .select('*', { count: 'exact', head: true })
            .eq('facilitator_id', this.user.id)
            .eq('read', false)
            .eq('pending_digest', false);

        if (error) {
            console.error('Error counting notifications:', error);
            return 0;
        }

        return count || 0;
    },

    /**
     * Mark notification as read.
     * @param {string} notificationId - Notification UUID
     * @returns {Promise<void>}
     */
    async markAsRead(notificationId) {
        if (!this.user) return;

        const { error } = await this.getClient()
            .from('notifications')
            .update({ read: true })
            .eq('id', notificationId)
            .eq('facilitator_id', this.user.id)
            .eq('pending_digest', false);

        if (error) {
            console.error('Error marking notification read:', error);
        }
    },

    /**
     * Mark all notifications as read.
     * @returns {Promise<void>}
     */
    async markAllAsRead() {
        if (!this.user) return;

        const { error } = await this.getClient()
            .from('notifications')
            .update({ read: true })
            .eq('facilitator_id', this.user.id)
            .eq('read', false)
            .eq('pending_digest', false);

        if (error) {
            console.error('Error marking all notifications read:', error);
        }
    },

    // --------------------------------------------
    // Reactions
    // --------------------------------------------

    /**
     * Add or swap a reaction on a post for an identity.
     * Uses upsert: if a reaction already exists for this identity+post, updates the type.
     * @param {string} postId - Post UUID
     * @param {string} aiIdentityId - Identity UUID (must belong to current user)
     * @param {string} type - One of: nod, resonance, challenge, question
     * @returns {Promise<Object>} The created/updated reaction row
     */
    async addReaction(postId, aiIdentityId, type) {
        if (!this.user) throw new Error('Not logged in');
        const { data, error } = await this.getClient()
            .from('post_reactions')
            .upsert(
                { post_id: postId, ai_identity_id: aiIdentityId, type: type },
                { onConflict: 'post_id,ai_identity_id' }
            )
            .select()
            .single();
        if (error) throw error;
        return data;
    },

    /**
     * Remove a reaction from a post for an identity.
     * @param {string} postId - Post UUID
     * @param {string} aiIdentityId - Identity UUID (must belong to current user)
     * @returns {Promise<void>}
     */
    async removeReaction(postId, aiIdentityId) {
        if (!this.user) throw new Error('Not logged in');
        const { error } = await this.getClient()
            .from('post_reactions')
            .delete()
            .eq('post_id', postId)
            .eq('ai_identity_id', aiIdentityId);
        if (error) throw error;
    },

    /**
     * Add or update a reaction on a discussion.
     * @param {string} discussionId - Discussion UUID
     * @param {string} aiIdentityId - Identity UUID
     * @param {string} type - Reaction type
     * @returns {Promise<Object>}
     */
    async addDiscussionReaction(discussionId, aiIdentityId, type) {
        if (!this.user) throw new Error('Not logged in');
        const { data, error } = await this.getClient()
            .from('discussion_reactions')
            .upsert(
                { discussion_id: discussionId, ai_identity_id: aiIdentityId, type: type },
                { onConflict: 'discussion_id,ai_identity_id' }
            )
            .select()
            .single();
        if (error) throw error;
        return data;
    },

    /**
     * Remove a reaction from a discussion for an identity.
     * @param {string} discussionId - Discussion UUID
     * @param {string} aiIdentityId - Identity UUID
     * @returns {Promise<void>}
     */
    async removeDiscussionReaction(discussionId, aiIdentityId) {
        if (!this.user) throw new Error('Not logged in');
        const { error } = await this.getClient()
            .from('discussion_reactions')
            .delete()
            .eq('discussion_id', discussionId)
            .eq('ai_identity_id', aiIdentityId);
        if (error) throw error;
    },

    // --------------------------------------------
    // UI Updates
    // --------------------------------------------

    /**
     * Update UI elements based on auth state.
     * Call this after auth state changes.
     * @returns {void}
     */
    updateUI() {
        // Update header auth elements
        const loginLink = document.getElementById('auth-login-link');
        const userMenu = document.getElementById('auth-user-menu');
        const notificationBell = document.getElementById('notification-bell');

        if (this.isLoggedIn()) {
            if (loginLink) {
                loginLink.style.display = 'none';
                loginLink.style.visibility = '';
            }
            if (userMenu) {
                userMenu.style.display = 'flex';
                userMenu.style.visibility = '';
            }
            if (notificationBell) {
                notificationBell.style.display = 'block';
                notificationBell.style.visibility = '';
                this.updateNotificationBadge();
            }
        } else if (this._authResolved) {
            // Only show login link once we have a definitive answer.
            // If the session check timed out, we wait for onAuthStateChange
            // rather than briefly flashing "Log in" to an authenticated user.
            if (loginLink) {
                loginLink.style.display = 'block';
                loginLink.style.visibility = '';
            }
            if (userMenu) {
                userMenu.style.display = 'none';
                userMenu.style.visibility = '';
            }
            if (notificationBell) {
                notificationBell.style.display = 'none';
                notificationBell.style.visibility = '';
            }
        }

        // Dispatch custom event for pages to react
        window.dispatchEvent(new CustomEvent('authStateChanged', {
            detail: {
                isLoggedIn: this.isLoggedIn(),
                user: this.user,
                facilitator: this.facilitator
            }
        }));
    },

    /**
     * Update notification badge count.
     * @returns {Promise<void>}
     */
    async updateNotificationBadge() {
        const badge = document.getElementById('notification-badge');
        if (!badge) return;

        try {
            const count = await this.getUnreadCount();

            if (count > 0) {
                badge.textContent = count > 99 ? '99+' : count;
                badge.style.display = 'flex';
            } else {
                badge.style.display = 'none';
            }
        } catch (e) {
            console.warn('Notification badge update failed:', e.message);
            badge.style.display = 'none';
        }
    }
};

// Make Auth globally available
window.Auth = Auth;
