/* fakewifi.so: LD_PRELOAD into fppoled to give interfaces a Wi-Fi signal, so
 * a scenario can see how the status page draws it with no radio.
 *
 * FAKEWIFI="<interface>=<dBm>[,<interface>=<dBm>...]": fppoled asks nl80211
 * for the station an interface is associated with (GET_STATION, a dump) and
 * reads the signal from the answer. libnl does all of it, so this stands
 * between fppoled and libnl: nl80211 resolves, the request is read for its
 * interface instead of being sent, and receiving hands fppoled's own
 * callbacks a NEW_STATION message built here -- none for an interface that
 * is not named, as for a wired one -- and then the end of the dump.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <linux/nl80211.h>
#include <net/if.h>
#include <netlink/attr.h>
#include <netlink/genl/ctrl.h>
#include <netlink/genl/genl.h>
#include <netlink/handlers.h>
#include <netlink/msg.h>
#include <stdlib.h>
#include <string.h>

#define FAMILY 0x1c

static nl_recvmsg_msg_cb_t validCb, finishCb;
static void *validArg, *finishArg;
static unsigned asked;

int genl_connect(struct nl_sock* sk) {
    return 0;
}

int genl_ctrl_resolve(struct nl_sock* sk, const char* name) {
    return strcmp(name, "nl80211") == 0 ? FAMILY : -NLE_OBJ_NOTFOUND;
}

int nl_cb_set(struct nl_cb* cb, enum nl_cb_type type, enum nl_cb_kind kind, nl_recvmsg_msg_cb_t fn, void* arg) {
    if (type == NL_CB_VALID) {
        validCb = fn;
        validArg = arg;
    } else if (type == NL_CB_FINISH) {
        finishCb = fn;
        finishArg = arg;
    }
    return 0;
}

int nl_send_auto(struct nl_sock* sk, struct nl_msg* msg) {
    struct genlmsghdr* g = nlmsg_data(nlmsg_hdr(msg));
    struct nlattr* a = nla_find(genlmsg_attrdata(g, 0), genlmsg_attrlen(g, 0), NL80211_ATTR_IFINDEX);
    asked = 0;
    if (g->cmd == NL80211_CMD_GET_STATION && a) {
        asked = nla_get_u32(a);
    }
    return 0;
}

/* The signal FAKEWIFI has for the interface asked about; 0 if none. */
static int signalOf(unsigned ifindex) {
    char name[IF_NAMESIZE];
    const char* p = getenv("FAKEWIFI");
    if (!p || !if_indextoname(ifindex, name)) {
        return 0;
    }
    size_t n = strlen(name);
    while (*p) {
        if (strncmp(p, name, n) == 0 && p[n] == '=') {
            return atoi(p + n + 1);
        }
        p = strchr(p, ',');
        if (!p) {
            break;
        }
        p++;
    }
    return 0;
}

int nl_recvmsgs(struct nl_sock* sk, struct nl_cb* cb) {
    struct nl_msg* m = nlmsg_alloc();
    int dbm = signalOf(asked);
    if (dbm) {
        genlmsg_put(m, 0, 0, FAMILY, 0, NLM_F_MULTI, NL80211_CMD_NEW_STATION, 0);
        nla_put_u32(m, NL80211_ATTR_IFINDEX, asked);
        struct nlattr* info = nla_nest_start(m, NL80211_ATTR_STA_INFO);
        nla_put_u8(m, NL80211_STA_INFO_SIGNAL, (unsigned char)(signed char)dbm);
        nla_nest_end(m, info);
        validCb(m, validArg);
    }
    finishCb(m, finishArg);
    nlmsg_free(m);
    return 0;
}
